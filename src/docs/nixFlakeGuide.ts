import fs from 'node:fs';
import path from 'node:path';

export const NIX_FLAKE_GUIDE_URI = 'sidemu://docs/nix-flake';

let cachedGuide: string | null = null;

export function getNixFlakeGuide(): string {
  if (cachedGuide !== null) {
    return cachedGuide;
  }
  for (const rel of ['../README.md', '../readme.md', '../../README.md', '../../readme.md', 'README.md', 'readme.md']) {
    const candidate = path.resolve(__dirname, rel);
    try {
      const md = fs.readFileSync(candidate, 'utf8');
      const start = md.indexOf('## Nix Flake');
      if (start !== -1) {
        const rest = md.slice(start);
        const nextH2 = rest.indexOf('\n## ', 4);
        const section = (nextH2 === -1 ? rest : rest.slice(0, nextH2)).trim();
        cachedGuide = `# Structuring a Nix \`flake.nix\` for Sidemu\n\n${section}\n`;
        return cachedGuide;
      }
    } catch {
      // Try next candidate path
    }
  }
  return '# Structuring a Nix `flake.nix` for Sidemu\n\nSee README.md for Nix flake templates.\n';
}
