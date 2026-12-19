import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { RustBackend, findFreePort } from './rustGateway';

/**
 * One Rust gateway (static UI mode) and scheduler per test file, on a free port, with
 * a temp data dir. See `rustGateway.ts` for the environment.
 */
export class ManagedServer {
  private backend: RustBackend | null = null;
  private port = 0;
  private tempDir: string | null = null;

  async start(): Promise<void> {
    this.port = await findFreePort();
    this.tempDir = await mkdtemp(path.join(os.tmpdir(), 'openworker-e2e-'));
    try {
      this.backend = await RustBackend.start({
        port: this.port,
        dataDir: this.tempDir,
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.backend) {
      const backend = this.backend;
      this.backend = null;
      await backend.stop();
    }

    if (this.tempDir) {
      const dir = this.tempDir;
      this.tempDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  httpUrl(path = ''): string {
    return `http://127.0.0.1:${this.port}${path}`;
  }

  wsBaseUrl(): string {
    return `ws://127.0.0.1:${this.port}/ws`;
  }

  wsUrl(): string {
    return `${this.wsBaseUrl()}?protocol=v2`;
  }
}
