import { InvalidInput, type Caller, type Engram } from "./engram.ts";

export type Reminders = { url: string; token: string };
export type ReminderInput = { memoryId?: unknown; at?: unknown; timeZone?: unknown; note?: unknown };
// The control plane turned a reminder away, with its own reason for the caller.
export class ReminderRefused extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// Sets a reminder for the calling person: the memory is read as them first, so one they can't see is refused here
// (as OpenBrain refuses it), and then the control plane keeps it. The control plane checks the time and the note.
export async function setReminder(r: Reminders, engram: Engram, caller: Caller, brain: string, input: ReminderInput) {
  const account = await engram.personOf(caller);
  if (typeof input.memoryId !== "string") throw new InvalidInput("memoryId is the memory's id");
  await engram.get(caller, input.memoryId);
  let res: Response;
  try {
    res = await fetch(`${r.url.replace(/\/+$/, "")}/api/admin/reminders`, {
      method: "POST", headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json" },
      body: JSON.stringify({ brain, account, memoryId: input.memoryId, at: input.at, timeZone: input.timeZone, note: input.note }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ReminderRefused(503, "reminders can't be set just now; try again in a minute");
  }
  const data = await res.json().catch(() => null) as { error?: unknown; reminder?: unknown } | null;
  if (res.status === 201 && data?.reminder) return { reminder: data.reminder };
  if ([400, 404, 429].includes(res.status) && typeof data?.error === "string") throw new ReminderRefused(res.status, data.error);
  throw new Error(`control plane reminders: ${res.status}`);
}
