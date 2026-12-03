import * as Schema from "effect/Schema";

export class DeliveryQueueSendError extends Schema.TaggedError<DeliveryQueueSendError>()(
  "DeliveryQueueSendError",
  { queue: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to enqueue a '${this.queue}' delivery`;
  }
}
