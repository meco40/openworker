import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManagedServer } from '../_shared/managedServer';
import { createPersona } from '../_shared/personas';
import { createWsRpcClient } from '../_shared/wsRpcClient';

type HistoryMessage = { content?: string; role?: string };

describe('ws subagents e2e', () => {
  const server = new ManagedServer();
  let personaId = '';

  beforeAll(async () => {
    await server.start();
    personaId = await createPersona(server, 'E2E Lead');
  }, 180_000);

  afterAll(async () => {
    await server.stop();
  });

  it('spawns a second agent from the chat and lists its run for the conversation', async () => {
    const client = await createWsRpcClient(server.wsUrl());
    const reset = await client.request('sessions.reset', { title: 'subagents-e2e' });
    const conversationId = (reset.payload as { conversationId: string }).conversationId;
    const say = (content: string) =>
      client.stream('chat.stream', { conversationId, content, personaId });
    const agentReplies = async () => {
      const history = await client.request('chat.history', { conversationId, limit: 50 });
      return (history.payload as HistoryMessage[])
        .filter((message) => message.role === 'agent')
        .map((message) => String(message.content || ''));
    };

    await say('/subagents spawn worker Fasse den Projektstand zusammen');
    const spawned = (await agentReplies()).some((text) =>
      text.startsWith('Spawned subagent worker ('),
    );
    expect(spawned).toBe(true);

    await say('/subagents list');
    const list = (await agentReplies()).find((text) => text.startsWith('Subagents'));
    expect(list).toBeDefined();
    expect(list).toMatch(/\bworker \(/);

    await client.close();
  });
});
