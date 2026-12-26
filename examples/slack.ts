import {
  type Bot,
  type Operation,
  type Space,
  status,
  type Thread,
} from "../packages/sdk/src/index.ts";

interface OwnerDm {
  workspaceId: string;
  ownerId: string;
  botUserId: string;
  channelId: string;
}

// Normalize verified events in your existing listener.
interface SlackMessage {
  workspaceId: string;
  channelId: string;
  senderId: string;
  isPrivateDm: boolean;
  isHumanMessage: boolean;
  messageTs: string;
  rootTs?: string;
  text: string;
}

interface SlackSpace {
  thread(options: Parameters<Space["thread"]>[0]): {
    ask(
      options: Parameters<Thread["ask"]>[0],
    ): Promise<Pick<Operation, "id" | "status" | "result">>;
  };
}

const block = { section: "section", plainText: "plain_text" } as const;

interface SlackReply {
  channel: string;
  thread_ts: string;
  text: string;
  blocks: [{ type: typeof block.section; text: { type: typeof block.plainText; text: string } }];
}

const timestamp = /^\d{1,16}\.\d{6}$/u;

export function createSlackHandler(
  dm: OwnerDm,
  space: SlackSpace,
  bot: Bot,
  postOnce: (key: string, reply: SlackReply) => Promise<void>,
) {
  const { workspaceId, ownerId, botUserId, channelId } = dm;
  return async (message: SlackMessage) => {
    const { messageTs, rootTs = messageTs, text } = message;
    if (
      message.workspaceId !== workspaceId ||
      message.channelId !== channelId ||
      message.senderId !== ownerId ||
      message.senderId === botUserId ||
      message.isPrivateDm !== true ||
      message.isHumanMessage !== true ||
      !timestamp.test(messageTs) ||
      !timestamp.test(rootTs) ||
      !text.trim()
    ) {
      return;
    }

    const scope = `slack:${workspaceId}:${channelId}`;
    const requestId = `${scope}:${messageTs}`;
    const thread = space.thread({ id: `${scope}:${rootTs}`, bot });
    const turn = await thread.ask({ requestId, prompt: text, wait: true });
    const label = `GetTomo task #${turn.id} · ${turn.status}`;
    const detail =
      turn.status === status.completed && turn.result
        ? Array.from(turn.result).slice(0, 1400).join("")
        : turn.status === status.needsAttention
          ? "Open the connected runtime to review."
          : "";
    await postOnce(`${requestId}:${turn.status}`, {
      channel: channelId,
      thread_ts: rootTs,
      text: label,
      blocks: [
        {
          type: block.section,
          text: { type: block.plainText, text: detail ? `${label}\n${detail}` : label },
        },
      ],
    });
    return { operationId: turn.id, status: turn.status };
  };
}
