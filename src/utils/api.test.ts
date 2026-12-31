import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveApiUrl, resolveWsUrl } from './api.ts';

test('uses same-origin relative paths when no external sync server is configured', () => {
  assert.equal(resolveApiUrl('/api/status'), '/api/status');
  assert.equal(resolveApiUrl('api/pair/create', '   '), '/api/pair/create');
  assert.equal(
    resolveWsUrl('/ws', undefined, { protocol: 'https:', host: 'twostream.example.com' }),
    'wss://twostream.example.com/ws'
  );
  assert.equal(
    resolveWsUrl('/ws', '', { protocol: 'http:', host: 'localhost:3000' }),
    'ws://localhost:3000/ws'
  );
});

test('routes API and WebSocket URLs to configured external free-tier worker origin', () => {
  assert.equal(
    resolveApiUrl('/api/status', 'https://twostream-sync.demo.workers.dev/'),
    'https://twostream-sync.demo.workers.dev/api/status'
  );
  assert.equal(
    resolveApiUrl('/api/pair/join', 'https://twostream-sync.demo.workers.dev/ignored?x=1'),
    'https://twostream-sync.demo.workers.dev/api/pair/join'
  );
  assert.equal(
    resolveWsUrl('/ws', 'https://twostream-sync.demo.workers.dev', {
      protocol: 'https:',
      host: 'twostream.pages.dev',
    }),
    'wss://twostream-sync.demo.workers.dev/ws'
  );
  assert.equal(
    resolveWsUrl('/ws', 'http://localhost:8787', {
      protocol: 'http:',
      host: 'localhost:3000',
    }),
    'ws://localhost:8787/ws'
  );
});
