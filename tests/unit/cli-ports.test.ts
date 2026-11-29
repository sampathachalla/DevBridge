import { describe, expect, it } from 'vitest';
import {
  parseLsofListeners,
  parseNetstatListeners,
} from '../../clients/cli/src/commands/ports.js';

describe('ports command listener parsing', () => {
  it('parses and deduplicates lsof listeners by port', () => {
    const listeners = parseLsofListeners(`p101
cnode
n*:3000
n127.0.0.1:3000
p202
cpython
n[::1]:8000
`);

    expect(listeners).toEqual([
      { port: 3000, pid: 101, process: 'node' },
      { port: 8000, pid: 202, process: 'python' },
    ]);
  });

  it('parses Windows netstat listeners', () => {
    const listeners = parseNetstatListeners(`
  TCP    0.0.0.0:3000      0.0.0.0:0      LISTENING       101
  TCP    [::]:5173         [::]:0         LISTENING       202
  TCP    127.0.0.1:9000    127.0.0.1:50000 ESTABLISHED    303
`);

    expect(listeners).toEqual([
      { port: 3000, pid: 101 },
      { port: 5173, pid: 202 },
    ]);
  });
});
