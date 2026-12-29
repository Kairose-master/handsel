import { NextResponse } from 'next/server'

/** Old relative markdown URL. Send it to the page that renders the same file. */
export function GET(request: Request) {
  return NextResponse.redirect(new URL('/examples/hire-an-office', request.url), 308)
}
