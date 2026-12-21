import { StringDecoder } from "node:string_decoder";
import { MAX_CAPTURED_CHARS, MAX_CAPTURED_LINES } from "./constants";

export class OutputCapture {
  private readonly decoder = new StringDecoder("utf8");
  private tail = "";

  addChunk(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    // Line limits alone cannot bound a long, unterminated line.
    this.tail = (this.tail + text).slice(-MAX_CAPTURED_CHARS);
  }

  getText(): string {
    const lines = this.tail.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-MAX_CAPTURED_LINES).join("\n");
  }
}
