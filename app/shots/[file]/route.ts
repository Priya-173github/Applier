import fs from "node:fs";
import path from "node:path";
import { SHOTS_DIR } from "@/lib/db";

export async function GET(_req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const safe = path.basename(file);
  const full = path.join(SHOTS_DIR, safe);
  if (!safe.endsWith(".png") || !fs.existsSync(full)) return new Response("Not found", { status: 404 });
  return new Response(fs.readFileSync(full), { headers: { "content-type": "image/png", "cache-control": "private, max-age=86400" } });
}
