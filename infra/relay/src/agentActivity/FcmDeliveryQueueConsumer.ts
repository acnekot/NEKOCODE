import * as Effect from "effect/Effect";

import * as FcmDeliveries from "./FcmDeliveries.ts";

export interface FcmQueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly ack: () => void;
  readonly retry: () => void;
}

export const processMessage = Effect.fn("relay.fcm_delivery_queue.process_message")(function* (
  message: FcmQueueMessage,
) {
  const deliveries = yield* FcmDeliveries.FcmDeliveries;
  yield* deliveries.process(message.body).pipe(
    Effect.matchEffect({
      // The enclosing operation owns the span for this inline handler.
      onFailure: Effect.fnUntraced(function* (error) {
        message.retry();
        yield* Effect.logWarning("FCM queue delivery failed; retrying message", {
          messageId: message.id,
          errorTag: error._tag,
        });
      }),
      onSuccess: () => Effect.sync(() => message.ack()),
    }),
  );
});
