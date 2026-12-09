/** An ops request the user can fix (bad parameter, wrong state). status is the HTTP status to answer with. */
export class OpsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "OpsError";
  }
}
