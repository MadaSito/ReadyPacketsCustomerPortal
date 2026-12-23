/**
 * Increment 26 (L-26k): single production writer to the `orders` table.
 * Both `orderService.create` and `portable.importOrder` insert through this helper so every newly created
 * order invokes `applyPhaseTemplatesInTx` atomically in the same transaction.
 */
import { eq } from "drizzle-orm";
import type { Tx } from "../../core/types.js";
import { applyPhaseTemplatesInTx, type ApplyPhaseTemplatesDeps } from "./questions.js";
import { orders } from "./schema.js";
import type { BoundWorkflow } from "./workflows.js";

export interface InsertOrderRowInput {
  row: typeof orders.$inferInsert & { publicId: string };
  bound: BoundWorkflow;
  trigger: "create" | "import";
  /** True for trashed or tombstone imports, where phase templates must not be applied. */
  skipTemplates?: boolean;
  /** True when the order's status is classified as canceled by `isCanceledStatus` (N-26y). */
  canceled: boolean;
}

export async function insertOrderRowInTx(
  tx: Tx,
  deps: ApplyPhaseTemplatesDeps,
  input: InsertOrderRowInput,
): Promise<{ id: number; publicId: string }> {
  await tx.insert(orders).values(input.row);
  const [inserted] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.publicId, input.row.publicId))
    .limit(1);
  const orderId = inserted!.id;
  if (!input.skipTemplates) {
    await applyPhaseTemplatesInTx(tx, deps, {
      orderId,
      orderPublicId: input.row.publicId,
      bound: input.bound,
      statusKey: input.row.statusKey,
      lockState: input.row.lockState ?? "none",
      trigger: input.trigger,
      canceled: input.canceled,
    });
  }
  return { id: orderId, publicId: input.row.publicId };
}
