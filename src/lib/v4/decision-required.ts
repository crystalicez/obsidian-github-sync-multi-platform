/** Repeating the sync cannot help until the user decides or corrects something. */
export class V4DecisionRequiredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "V4DecisionRequiredError"
  }
}
