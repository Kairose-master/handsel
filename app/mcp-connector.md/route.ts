import { NextResponse } from 'next/server'

/** Old relative markdown URL. Send it to the page that renders the same file. */
export function GET(request: Request) {
  return NextResponse.redirect(new URL('/docs/mcp-connector', request.url), 308)
}
