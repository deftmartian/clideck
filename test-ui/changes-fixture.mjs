// A realistic temporary repository for the Changes view lanes (changes-view-browser.mjs and the screenshot gallery):
// several languages, a staged-and-edited file, a rename, a binary, an untracked file, a deletion, a mode change, a
// file past the cap (a card) and one with a very long line (the patch renderer). On branch feature/limiter, two
// commits ahead of main, with the rest uncommitted.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
export const sh = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const put = (root, path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const filler = (n, make) => Array.from({ length: n }, (_, i) => make(i)).join('\n') + '\n';

const SERVICE_OLD = `"""Fetch and cache user profiles."""
from __future__ import annotations
import asyncio
from dataclasses import dataclass, field
from typing import Optional

TTL = 30.0


@dataclass(frozen=True)
class Profile:
    id: int
    name: str
    tags: list[str] = field(default_factory=list)


class Cache:
    def __init__(self, ttl: float = TTL) -> None:
        self._items: dict[int, Profile] = {}
        self.ttl = ttl

    async def get(self, uid: int) -> Optional[Profile]:
        if uid in self._items:
            return self._items[uid]
        await asyncio.sleep(0.01)
        return None

    def clear(self) -> None:
        self._items.clear()


def valid(email: str) -> bool:
    return "@" in email and len(email) <= 254


def describe(profile: Profile) -> str:
    return f"{profile.name} ({len(profile.tags)} tags)"
${filler(24, (i) => `# padding line ${i} keeps the changes apart so unchanged regions collapse`)}
if __name__ == "__main__":
    print(valid("a@example.com"))
`;
const SERVICE_NEW = SERVICE_OLD
  .replace('TTL = 30.0', 'TTL = 60.0  # seconds')
  .replace('        if uid in self._items:\n            return self._items[uid]\n        await asyncio.sleep(0.01)\n        return None',
    '        hit = self._items.get(uid)\n        if hit is not None:\n            return hit\n        await asyncio.sleep(0.01)\n        return await self._fetch(uid)\n\n    async def _fetch(self, uid: int) -> Optional[Profile]:\n        return None')
  .replace('    return "@" in email and len(email) <= 254', '    local, _, domain = email.partition("@")\n    return bool(local) and "." in domain and len(email) <= 254')
  .replace('print(valid("a@example.com"))', 'print(valid("a@example.com"), describe(Profile(1, "Ada")))');

const STORE_OLD = `import { useState } from "react";
import type { Session } from "./types";

export interface Props { sessions: Session[]; onPick?: (id: string) => void }

export function SessionList({ sessions, onPick }: Props) {
  const [query, setQuery] = useState("");
  const shown = sessions.filter((s) => s.name.includes(query));
  return (
    <ul className="list">
      {shown.map((s) => <li key={s.id} onClick={() => onPick?.(s.id)}>{s.name}</li>)}
    </ul>
  );
}
`;
const STORE_NEW = STORE_OLD.replace('import { useState } from "react";', 'import { useMemo, useState } from "react";')
  .replace('  const shown = sessions.filter((s) => s.name.includes(query));', '  const shown = useMemo(() => sessions.filter((s) => s.name.toLowerCase().includes(query.toLowerCase())), [sessions, query]);')
  .replace('    <ul className="list">', '    <ul className="list" data-count={shown.length}>');

const MAIN_OLD = `package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Println("usage: tool <name>")
		os.Exit(2)
	}
	fmt.Printf("hello %s\\n", os.Args[1])
}
`;
const MAIN_NEW = MAIN_OLD.replace('fmt.Println("usage: tool <name>")', 'fmt.Fprintln(os.Stderr, "usage: tool <name>")').replace('\t\tos.Exit(2)', '\t\tos.Exit(64)');

const LIMITER_OLD = `use std::collections::HashMap;

pub struct Limiter { buckets: HashMap<String, u32>, max: u32 }

impl Limiter {
    pub fn new(max: u32) -> Self { Self { buckets: HashMap::new(), max } }
    pub fn hit(&mut self, key: &str) -> Result<u32, String> {
        let n = self.buckets.entry(key.to_string()).or_insert(0);
        *n += 1;
        if *n > self.max { Err(format!("over limit: {}", key)) } else { Ok(*n) }
    }
}
${filler(18, (i) => `// note ${i}: the limiter is deliberately tiny`)}`;
const LIMITER_NEW = LIMITER_OLD.replace('Result<u32, String>', 'Result<u32, LimitError>').replace('Err(format!("over limit: {}", key))', 'Err(LimitError::Over(key.to_string()))')
  .replace('pub struct Limiter', '#[derive(Debug)]\npub enum LimitError { Over(String) }\n\npub struct Limiter');

export function makeChangesRepo(root) {
  sh(root, 'init', '-q', '-b', 'main'); sh(root, 'config', 'user.name', 'Test'); sh(root, 'config', 'user.email', 't@example.com');
  put(root, 'src/service.py', SERVICE_OLD); put(root, 'web/store.tsx', STORE_OLD); put(root, 'cmd/tool/main.go', MAIN_OLD);
  put(root, 'src/limiter.rs', LIMITER_OLD);
  put(root, 'styles/app.css', `:root { --accent: #e18063; --radius: 8px; }\n\n.card { border-radius: var(--radius); padding: 12px; }\n.card:hover { background: color-mix(in srgb, var(--accent) 10%, white); }\n`);
  put(root, 'README.md', '# Tool\n\nA small tool.\n\n## Usage\n\nRun `tool <name>`.\n');
  put(root, 'config/app.yaml', 'name: tool\nretries: 3\nfeatures:\n  - cache\n  - limiter\nverbose: false\n');
  put(root, 'db/schema.sql', 'CREATE TABLE users (\n  id integer PRIMARY KEY,\n  email text NOT NULL\n);\n');
  put(root, 'scripts/run.sh', '#!/bin/sh\necho running\n');
  put(root, 'docs/old-notes.txt', 'remove me\nsoon\n');
  put(root, 'data/huge.json', '{"a":1}\n'); put(root, 'data/wide.min.js', 'var a = 1;\n');
  writeFileSync(join(root, 'assets-logo.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 1, 2, 3, 4]));
  sh(root, 'add', '.'); sh(root, 'commit', '-qm', 'initial');
  // two commits on the feature branch
  sh(root, 'checkout', '-q', '-b', 'feature/limiter');
  put(root, 'config/app.yaml', 'name: tool\nretries: 5\nfeatures:\n  - cache\n  - limiter\nverbose: false\n'); sh(root, 'commit', '-qam', 'retry more');
  put(root, 'README.md', '# Tool\n\nA small tool with a rate limiter.\n\n## Usage\n\nRun `tool <name>`.\n\n## Limits\n\nSee `limiter.rs`.\n'); sh(root, 'commit', '-qam', 'document limits');
  // uncommitted work
  put(root, 'src/service.py', SERVICE_NEW); sh(root, 'add', 'src/service.py');                 // staged...
  put(root, 'src/service.py', SERVICE_NEW.replace('"""Fetch and cache user profiles."""', '"""Fetch and cache user profiles (with a fetch hook)."""'));   // ...and edited again
  put(root, 'web/store.tsx', STORE_NEW); put(root, 'cmd/tool/main.go', MAIN_NEW);
  sh(root, 'mv', 'src/limiter.rs', 'src/ratelimit.rs'); put(root, 'src/ratelimit.rs', LIMITER_NEW);
  put(root, 'styles/app.css', `:root { --accent: #e18063; --radius: 10px; --gap: 12px; }\n\n.card { border-radius: var(--radius); padding: var(--gap); }\n.card:hover { background: color-mix(in srgb, var(--accent) 14%, white); }\n.card[aria-selected="true"] { outline: 2px solid var(--accent); }\n`);
  put(root, 'db/schema.sql', 'CREATE TABLE users (\n  id integer PRIMARY KEY,\n  email text NOT NULL,\n  created_at timestamptz DEFAULT now()\n);\n\nCREATE INDEX users_email_idx ON users (email);\n');
  rmSync(join(root, 'docs/old-notes.txt')); chmodSync(join(root, 'scripts/run.sh'), 0o755);
  writeFileSync(join(root, 'assets-logo.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 9, 9, 9, 9, 7]));
  put(root, 'data/huge.json', '[' + Array.from({ length: 300000 }, (_, i) => `{"id":${i},"name":"item-${i}"}`).join(',\n') + ']\n');
  put(root, 'data/wide.min.js', 'var a = "' + 'x'.repeat(12000) + '";\n');
  put(root, 'web/Toolbar.tsx', 'export const Toolbar = () => <nav aria-label="tools">tools</nav>;\n');   // untracked
  return root;
}
