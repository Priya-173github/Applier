import { NextResponse, type NextRequest } from "next/server";

/** Optional password for the panel: set PANEL_PASSWORD in .env.local (any username works). */
export function proxy(req: NextRequest) {
  const pw = process.env.PANEL_PASSWORD;
  if (!pw) return NextResponse.next();
  const header = req.headers.get("authorization") ?? "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const pass = atob(encoded).split(":").slice(1).join(":");
    if (pass === pw) return NextResponse.next();
  }
  return new NextResponse("Authentication required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Applier"' } });
}

export const config = { matcher: ["/((?!_next/static|manifest.webmanifest).*)"] };
