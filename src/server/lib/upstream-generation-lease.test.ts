import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withSharedFileLease } from './upstream-generation-lease';

const exclusive = (path: string) => spawnSync('/usr/bin/flock', ['-x', '-n', path, '/usr/bin/true']).status;
describe('межпроцессная блокировка ротации', () => {
  it('удерживает shared lock после завершения helper и до конца операции', async () => {
    const root = await mkdtemp(join(tmpdir(), 'billok-lease-'));
    const path = join(root, 'exchange.lock');
    try {
      await writeFile(path, '', { mode: 0o644 });
      expect(exclusive(path)).toBe(0);
      await withSharedFileLease(path, process.getuid!(), async () => {
        expect(exclusive(path)).toBe(1);
        await withSharedFileLease(path, process.getuid!(), async () => {
          expect(exclusive(path)).toBe(1);
        });
        expect(exclusive(path)).toBe(1);
      });
      expect(exclusive(path)).toBe(0);
      await expect(
        withSharedFileLease(path, process.getuid!(), async () => {
          throw new Error('QA');
        }),
      ).rejects.toThrow('QA');
      expect(exclusive(path)).toBe(0);
      await chmod(path, 0o666);
      await expect(withSharedFileLease(path, process.getuid!(), async () => {})).rejects.toThrow();
      await chmod(path, 0o644);
      const link = join(root, 'link');
      await symlink(path, link);
      await expect(withSharedFileLease(link, process.getuid!(), async () => {})).rejects.toThrow();
      expect(execFileSync('/usr/bin/flock', ['-s', '-n', path, '/usr/bin/true']).length).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
