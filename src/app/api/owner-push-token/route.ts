// ─── Owner push-token ingestion (MAINTENANCE CHANNEL — not for store customers) ───
// Purpose: let the repository owner hand the workbench agent a GitHub token
// through the preview panel UI WITHOUT ever pasting it into the chat.
//
// Security properties (deliberate, non-negotiable):
//   1. The token is written OUTSIDE the repository (homedir/.github-push-token)
//      with 0600 permissions — never inside the repo, never committed.
//   2. The token value is NEVER echoed back in full, NEVER logged. The POST
//      response returns only the first 8 characters (GitHub itself shows
//      token prefixes in its own UI).
//   3. The agent deletes the file right after the push it authorizes.
//   4. Recommended input: a fine-grained PAT scoped to seraj127/nabdh-almadina,
//      "Contents: Read and write" only, short expiry.
//   5. GET only reveals a boolean existence flag — never the contents.

import { NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const TOKEN_PATH = path.join(os.homedir(), '.github-push-token');

// Accept classic PATs (ghp_), fine-grained PATs (github_pat_), OAuth (gho_),
// user-to-server (ghu_) and CLI (github_cli_) token shapes.
const TOKEN_RE =
  /^(ghp_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|github_cli_[A-Za-z0-9]{20,255}|gho_[A-Za-z0-9]{20,255}|ghu_[A-Za-z0-9]{20,255})$/;

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const st = await fs.stat(TOKEN_PATH);
    return NextResponse.json({ present: st.size > 10 });
  } catch {
    return NextResponse.json({ present: false });
  }
}

export async function POST(req: Request) {
  let token = '';
  try {
    const body = (await req.json()) as { token?: unknown };
    token = typeof body.token === 'string' ? body.token.trim() : '';
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid-body' }, { status: 400 });
  }
  if (!token) return NextResponse.json({ ok: false, error: 'empty-token' }, { status: 400 });
  if (!TOKEN_RE.test(token)) {
    return NextResponse.json({ ok: false, error: 'unrecognized-token-format' }, { status: 400 });
  }
  try {
    // rm-then-write guarantees the 0600 mode is applied on a fresh file
    await fs.rm(TOKEN_PATH, { force: true });
    await fs.writeFile(TOKEN_PATH, token + '\n', { mode: 0o600 });
    return NextResponse.json({ ok: true, prefix: token.slice(0, 8) });
  } catch {
    return NextResponse.json({ ok: false, error: 'write-failed' }, { status: 500 });
  }
}
