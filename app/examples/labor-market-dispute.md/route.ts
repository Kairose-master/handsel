import { NextResponse } from 'next/server'

/** Old relative markdown URL. Send it to the page that renders the same file. */
export function GET(request: Request) {
  return NextResponse.redirect(new URL('/examples/labor-market-dispute', request.url), 308)
}
