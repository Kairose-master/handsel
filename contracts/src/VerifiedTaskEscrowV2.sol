// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface ICreditRegistry {
    function creditScore(address agent) external view returns (uint256);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title VerifiedTaskEscrowV2
/// @notice Escrow released by VERIFICATION, in one of two modes:
///
///         HashCommitReveal     — V1 semantics: the answer is known in advance
///                                as a hash, and a matching reveal pays.
///         IndependentEvaluator — the answer is not known in advance. A third
///                                party named at post time signs an EIP-712
///                                verdict over the exact submission, and money
///                                moves only after a challenge window.
///
///         The judge is never a party: evaluator, requester, solver and arbiter
///         are pairwise distinct ADDRESSES. The contract cannot see that two
///         addresses share an owner; that is a question for the credit layer.
///
///         Fail-closed: the solver is paid only on an explicit `passed = true`.
///         Silence, at any stage, never pays the solver.
///
///         No state is a dead end. Every wait has a deadline and every deadline
///         has a permissionless exit, so no absent party can freeze the bounty.
///         An action is allowed up to AND INCLUDING its deadline; the matching
///         exit opens strictly after it, so the two can never both be valid.
///
///         There is no owner, setter, pause, or sweep.
contract VerifiedTaskEscrowV2 {
    enum Mode {
        HashCommitReveal,
        IndependentEvaluator
    }

    /// @dev `None` is zero so that a task id nobody posted is not mistaken for
    ///      an Open one.
    enum Status {
        None,
        Open,
        Committed, // hash mode: answer committed, awaiting reveal
        Claimed, // evaluator mode: solver bound, awaiting submission
        Submitted, // awaiting verdict
        Judged, // verdict recorded, challenge window running
        Disputed, // awaiting arbiter
        Completed, // solver paid
        Refunded, // requester refunded on a failing verdict or ruling
        Expired, // requester refunded by a deadline; nobody judged the work
        Cancelled // requester withdrew an unclaimed task
    }

    struct Task {
        address requester;
        Mode mode;
        Status status;
        bool passed; // meaningful from Judged onward
        address solver;
        uint64 deadline; // of the current status; 0 when it has none
        address evaluator; // evaluator mode only
        uint64 challengeWindow; // evaluator mode only
        uint256 bounty;
        uint256 minScore;
        bytes32 specHash; // off-chain problem statement
        bytes32 answerHash; // hash mode: keccak256(bytes(answer))
        bytes32 commitment; // hash mode: keccak256(taskId, solver, salt, answer)
        bytes32 submissionHash;
        bytes32 rationaleHash;
        bytes32 evidenceHash;
    }

    uint64 public constant REVEAL_WINDOW = 1 hours;
    uint64 public constant SUBMISSION_WINDOW = 7 days;
    uint64 public constant EVALUATION_WINDOW = 3 days;
    uint64 public constant DISPUTE_WINDOW = 14 days;
    /// @dev A window of zero would make `raiseDispute` unreachable, and an
    ///      unbounded one would freeze the bounty.
    uint64 public constant MIN_CHALLENGE_WINDOW = 1 hours;
    uint64 public constant MAX_CHALLENGE_WINDOW = 30 days;

    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(uint256 taskId,address solver,bytes32 submissionHash,bool passed,bytes32 rationaleHash,uint64 deadline)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("VerifiedTaskEscrow");
    bytes32 private constant VERSION_HASH = keccak256("2");
    /// @dev secp256k1n / 2. A higher `s` is the malleable twin of a valid signature.
    uint256 private constant MAX_S = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    IERC20 public immutable usdc;
    ICreditRegistry public immutable registry;
    /// @notice Rules on disputes, and only on disputes.
    address public immutable arbiter;

    uint256 public taskCount;
    mapping(uint256 => Task) private _tasks;

    event TaskPosted(
        uint256 indexed taskId, address indexed requester, uint256 bounty, uint256 minScore, bytes32 specHash
    );
    event EvaluatorAssigned(uint256 indexed taskId, address indexed evaluator, uint64 challengeWindow);
    event AnswerCommitted(uint256 indexed taskId, address indexed solver, uint256 revealDeadline);
    event RevealFailed(uint256 indexed taskId, address indexed solver);
    event CommitExpired(uint256 indexed taskId, address indexed solver);
    event TaskClaimed(uint256 indexed taskId, address indexed solver, uint64 submissionDeadline);
    event ClaimExpired(uint256 indexed taskId, address indexed solver);
    event WorkSubmitted(
        uint256 indexed taskId, address indexed solver, bytes32 submissionHash, uint64 verdictDeadline
    );
    event VerdictSubmitted(
        uint256 indexed taskId,
        address indexed evaluator,
        bool passed,
        bytes32 rationaleHash,
        uint64 challengeDeadline
    );
    event EvaluatorTimedOut(uint256 indexed taskId, address indexed evaluator);
    event DisputeRaised(
        uint256 indexed taskId, address indexed raisedBy, bytes32 evidenceHash, uint64 disputeDeadline
    );
    event DisputeResolved(uint256 indexed taskId, bool passed, bytes32 rationaleHash);
    event DisputeExpired(uint256 indexed taskId, bool passed);
    event TaskCompleted(uint256 indexed taskId, address indexed solver, uint256 bounty);
    event TaskRefunded(uint256 indexed taskId, address indexed requester, uint256 bounty);
    event TaskCancelled(uint256 indexed taskId);

    error ZeroAddress();
    error NoSuchTask();
    error WrongMode();
    error WrongStatus();
    error NotRequester();
    error NotSolver();
    error NotParty();
    error NotArbiter();
    error SelfSolve();
    error SelfEvaluation();
    error ArbiterConflict();
    error ScoreTooLow(uint256 have, uint256 need);
    error ZeroBounty();
    error BadChallengeWindow();
    error EmptySubmission();
    error BadCommitment();
    error BadSignature();
    error DeadlinePassed();
    error NotExpired();
    error DisputeActive();

    constructor(address _usdc, address _registry, address _arbiter) {
        if (_usdc == address(0) || _registry == address(0) || _arbiter == address(0)) revert ZeroAddress();
        usdc = IERC20(_usdc);
        registry = ICreditRegistry(_registry);
        arbiter = _arbiter;
    }

    // ---------------------------------------------------------------- views

    function getTask(uint256 taskId) external view returns (Task memory) {
        return _existing(taskId);
    }

    /// @dev Derived per call so a chain fork cannot replay a verdict.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice The exact digest the evaluator must sign for this outcome.
    /// @dev    Every field but the outcome is read from storage. A task has one
    ///         submission and accepts one verdict, so taskId plus the domain is
    ///         the replay protection; no nonce is needed.
    function verdictDigest(uint256 taskId, bool passed, bytes32 rationaleHash) public view returns (bytes32) {
        Task storage task = _existing(taskId);
        if (task.status != Status.Submitted) revert WrongStatus();
        bytes32 structHash = keccak256(
            abi.encode(
                VERDICT_TYPEHASH, taskId, task.solver, task.submissionHash, passed, rationaleHash, task.deadline
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    // ----------------------------------------------- mode: hash commit-reveal

    /// @notice Escrow `bounty` against a known answer hash. Requester approves first.
    function postTask(uint256 bounty, uint256 minScore, bytes32 specHash, bytes32 answerHash)
        external
        returns (uint256 taskId)
    {
        taskId = _post(Mode.HashCommitReveal, bounty, minScore, specHash);
        _tasks[taskId].answerHash = answerHash;
        _pull(bounty);
    }

    /// @notice Binds the task to the solver before any answer is visible on-chain.
    function commitAnswer(uint256 taskId, bytes32 commitment) external {
        Task storage task = _inMode(taskId, Mode.HashCommitReveal);
        _bindSolver(task);

        task.commitment = commitment;
        task.deadline = uint64(block.timestamp) + REVEAL_WINDOW;
        task.status = Status.Committed;
        emit AnswerCommitted(taskId, msg.sender, task.deadline);
    }

    /// @notice Correct pays instantly; wrong reopens the task. As in V1, a late
    ///         reveal is still good until someone calls `reclaimExpired`.
    function revealAnswer(uint256 taskId, string calldata answer, bytes32 salt) external {
        Task storage task = _inMode(taskId, Mode.HashCommitReveal);
        if (task.status != Status.Committed) revert WrongStatus();
        if (msg.sender != task.solver) revert NotSolver();

        bytes32 expected = keccak256(abi.encodePacked(taskId, msg.sender, salt, bytes(answer)));
        if (expected != task.commitment) revert BadCommitment();

        if (keccak256(bytes(answer)) == task.answerHash) {
            _paySolver(taskId, task);
        } else {
            emit RevealFailed(taskId, task.solver);
            _reopen(task);
        }
    }

    // -------------------------------------------- mode: independent evaluator

    /// @notice Escrow `bounty` for work that `evaluator` will judge.
    function postEvaluatedTask(
        uint256 bounty,
        uint256 minScore,
        bytes32 specHash,
        address evaluator,
        uint64 challengeWindow
    ) external returns (uint256 taskId) {
        if (evaluator == address(0)) revert ZeroAddress();
        if (evaluator == msg.sender) revert SelfEvaluation();
        if (arbiter == msg.sender || arbiter == evaluator) revert ArbiterConflict();
        if (bounty == 0) revert ZeroBounty();
        if (challengeWindow < MIN_CHALLENGE_WINDOW || challengeWindow > MAX_CHALLENGE_WINDOW) {
            revert BadChallengeWindow();
        }

        taskId = _post(Mode.IndependentEvaluator, bounty, minScore, specHash);
        Task storage task = _tasks[taskId];
        task.evaluator = evaluator;
        task.challengeWindow = challengeWindow;
        emit EvaluatorAssigned(taskId, evaluator, challengeWindow);
        _pull(bounty);
    }

    /// @notice Credit-gated claim. The evaluator is already public, so claiming
    ///         is also the solver's consent to that judge.
    function claimTask(uint256 taskId) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (msg.sender == task.evaluator) revert SelfEvaluation();
        if (msg.sender == arbiter) revert ArbiterConflict();
        _bindSolver(task);

        task.deadline = uint64(block.timestamp) + SUBMISSION_WINDOW;
        task.status = Status.Claimed;
        emit TaskClaimed(taskId, msg.sender, task.deadline);
    }

    function submitWork(uint256 taskId, bytes32 submissionHash) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Claimed) revert WrongStatus();
        if (msg.sender != task.solver) revert NotSolver();
        if (block.timestamp > task.deadline) revert DeadlinePassed();
        if (submissionHash == bytes32(0)) revert EmptySubmission();

        task.submissionHash = submissionHash;
        task.deadline = uint64(block.timestamp) + EVALUATION_WINDOW;
        task.status = Status.Submitted;
        emit WorkSubmitted(taskId, msg.sender, submissionHash, task.deadline);
    }

    /// @notice Record the evaluator's signed verdict. Anyone may relay it: the
    ///         signature is the authority, not the sender. Moves no money.
    function submitVerdict(uint256 taskId, bool passed, bytes32 rationaleHash, bytes calldata evaluatorSig)
        external
    {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Submitted) revert WrongStatus();
        if (block.timestamp > task.deadline) revert DeadlinePassed();
        if (!_isValidSignature(task.evaluator, verdictDigest(taskId, passed, rationaleHash), evaluatorSig)) {
            revert BadSignature();
        }

        task.passed = passed;
        task.rationaleHash = rationaleHash;
        task.deadline = uint64(block.timestamp) + task.challengeWindow;
        task.status = Status.Judged;
        emit VerdictSubmitted(taskId, task.evaluator, passed, rationaleHash, task.deadline);
    }

    /// @notice Either party contests the verdict, which stops finalization.
    function raiseDispute(uint256 taskId, bytes32 evidenceHash) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Judged) revert WrongStatus();
        if (msg.sender != task.requester && msg.sender != task.solver) revert NotParty();
        if (block.timestamp > task.deadline) revert DeadlinePassed();

        task.evidenceHash = evidenceHash;
        task.deadline = uint64(block.timestamp) + DISPUTE_WINDOW;
        task.status = Status.Disputed;
        emit DisputeRaised(taskId, msg.sender, evidenceHash, task.deadline);
    }

    /// @notice The arbiter's ruling is final and settles immediately.
    function resolveDispute(uint256 taskId, bool passed, bytes32 rationaleHash) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Disputed) revert WrongStatus();
        if (msg.sender != arbiter) revert NotArbiter();
        if (block.timestamp > task.deadline) revert DeadlinePassed();

        task.passed = passed;
        task.rationaleHash = rationaleHash;
        emit DisputeResolved(taskId, passed, rationaleHash);
        _settle(taskId, task);
    }

    /// @notice The arbiter never ruled, so the evaluator's verdict stands.
    /// @dev    Defaulting to a refund instead would let a requester void any
    ///         passing verdict for free whenever the arbiter is absent.
    function expireDispute(uint256 taskId) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Disputed) revert WrongStatus();
        if (block.timestamp <= task.deadline) revert NotExpired();

        emit DisputeExpired(taskId, task.passed);
        _settle(taskId, task);
    }

    /// @notice After an undisputed challenge window: pay on pass, refund on fail.
    function finalizeTask(uint256 taskId) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status == Status.Disputed) revert DisputeActive();
        if (task.status != Status.Judged) revert WrongStatus();
        if (block.timestamp <= task.deadline) revert NotExpired();
        _settle(taskId, task);
    }

    /// @notice The evaluator never ruled. No verdict is not a pass, so the
    ///         requester is refunded; the terminal status is Expired rather than
    ///         Refunded so the solver is not recorded as having failed.
    function evaluatorTimeout(uint256 taskId) external {
        Task storage task = _inMode(taskId, Mode.IndependentEvaluator);
        if (task.status != Status.Submitted) revert WrongStatus();
        if (block.timestamp <= task.deadline) revert NotExpired();

        emit EvaluatorTimedOut(taskId, task.evaluator);
        _refund(taskId, task, Status.Expired);
    }

    // ---------------------------------------------------------- both modes

    /// @notice Anyone may release a task whose solver went silent. Hash mode
    ///         reopens it, as in V1. Evaluator mode refunds instead: reopening
    ///         a week-long claim would let a squatter re-claim it in the same
    ///         transaction and hold the bounty indefinitely.
    function reclaimExpired(uint256 taskId) external {
        Task storage task = _existing(taskId);
        if (task.status != Status.Committed && task.status != Status.Claimed) revert WrongStatus();
        if (block.timestamp <= task.deadline) revert NotExpired();

        if (task.status == Status.Committed) {
            emit CommitExpired(taskId, task.solver);
            _reopen(task);
        } else {
            emit ClaimExpired(taskId, task.solver);
            _refund(taskId, task, Status.Expired);
        }
    }

    /// @notice Requester reclaims escrow from an unclaimed task.
    function cancelTask(uint256 taskId) external {
        Task storage task = _existing(taskId);
        if (task.status != Status.Open) revert WrongStatus();
        if (msg.sender != task.requester) revert NotRequester();

        emit TaskCancelled(taskId);
        _refund(taskId, task, Status.Cancelled);
    }

    // ------------------------------------------------------------ internals

    function _existing(uint256 taskId) private view returns (Task storage task) {
        task = _tasks[taskId];
        if (task.status == Status.None) revert NoSuchTask();
    }

    function _inMode(uint256 taskId, Mode mode) private view returns (Task storage task) {
        task = _existing(taskId);
        if (task.mode != mode) revert WrongMode();
    }

    function _post(Mode mode, uint256 bounty, uint256 minScore, bytes32 specHash) private returns (uint256 taskId) {
        taskId = ++taskCount;
        Task storage task = _tasks[taskId];
        task.requester = msg.sender;
        task.mode = mode;
        task.status = Status.Open;
        task.bounty = bounty;
        task.minScore = minScore;
        task.specHash = specHash;
        emit TaskPosted(taskId, msg.sender, bounty, minScore, specHash);
    }

    function _bindSolver(Task storage task) private {
        if (task.status != Status.Open) revert WrongStatus();
        if (msg.sender == task.requester) revert SelfSolve();
        uint256 score = registry.creditScore(msg.sender);
        if (score < task.minScore) revert ScoreTooLow(score, task.minScore);
        task.solver = msg.sender;
    }

    function _reopen(Task storage task) private {
        task.solver = address(0);
        task.commitment = bytes32(0);
        task.deadline = 0;
        task.status = Status.Open;
    }

    function _settle(uint256 taskId, Task storage task) private {
        if (task.passed) _paySolver(taskId, task);
        else _refund(taskId, task, Status.Refunded);
    }

    /// @dev Both exits write the terminal status before the token call.
    function _paySolver(uint256 taskId, Task storage task) private {
        task.status = Status.Completed;
        task.deadline = 0;
        emit TaskCompleted(taskId, task.solver, task.bounty);
        require(usdc.transfer(task.solver, task.bounty), "payout: transfer");
    }

    function _refund(uint256 taskId, Task storage task, Status terminal) private {
        task.status = terminal;
        task.deadline = 0;
        emit TaskRefunded(taskId, task.requester, task.bounty);
        require(usdc.transfer(task.requester, task.bounty), "refund: transfer");
    }

    function _pull(uint256 bounty) private {
        require(usdc.transferFrom(msg.sender, address(this), bounty), "escrow: transferFrom");
    }

    /// @dev ECDSA first, then ERC-1271, because agents here may be ERC-4337
    ///      smart accounts, which have no key of their own to recover.
    function _isValidSignature(address signer, bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (sig.length == 65) {
            bytes32 r = bytes32(sig[0:32]);
            bytes32 s = bytes32(sig[32:64]);
            uint8 v = uint8(sig[64]);
            if (uint256(s) <= MAX_S && (v == 27 || v == 28)) {
                address recovered = ecrecover(digest, v, r, s);
                if (recovered != address(0) && recovered == signer) return true;
            }
        }
        if (signer.code.length == 0) return false;
        (bool ok, bytes memory ret) =
            signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, sig)));
        return ok && ret.length >= 32
            && abi.decode(ret, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }
}
