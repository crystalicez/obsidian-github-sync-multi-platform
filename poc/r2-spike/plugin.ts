import { Modal, Notice, Platform, Plugin, requestUrl, Setting, type App } from "obsidian"
import type { HttpTransport } from "../../src/lib/object-store/s3-store"
import { formatBenchmark, runBenchmark } from "./benchmark"

const transport: HttpTransport = async request => {
  const response = await requestUrl({ url: request.url, method: request.method, headers: request.headers, throw: false, ...(request.body ? { body: request.body } : {}) })
  return { status: response.status, headers: response.headers, body: response.arrayBuffer }
}

/** Credentials stay in this modal's memory and are never saved. The vault is never read. */
class BenchmarkModal extends Modal {
  private endpoint = ""
  private bucket = ""
  private region = "auto"
  private accessKeyId = ""
  private secretAccessKey = ""

  constructor(app: App) { super(app) }

  override onOpen(): void {
    this.setTitle("S3 sync benchmark (Supabase, R2)")
    this.contentEl.createEl("p", {
      text: "Uses synthetic files only. Uploads and downloads about 25 MB each way, then deletes its own test objects. Credentials are not saved.",
    })
    const field = (name: string, placeholder: string, set: (value: string) => void, secret = false): void => {
      new Setting(this.contentEl).setName(name).addText(text => {
        text.setPlaceholder(placeholder).onChange(value => set(value.trim()))
        if (secret) text.inputEl.type = "password"
      })
    }
    field("Endpoint", "https://<project>.storage.supabase.co/storage/v1/s3", value => { this.endpoint = value })
    field("Bucket", "obsidian-sync-spike", value => { this.bucket = value })
    field("Region", "Supabase project region; auto for R2", value => { this.region = value || "auto" })
    field("Access key ID", "", value => { this.accessKeyId = value })
    field("Secret access key", "", value => { this.secretAccessKey = value }, true)
    const output = this.contentEl.createEl("pre")
    output.style.whiteSpace = "pre-wrap"
    output.style.userSelect = "text"
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText("Run benchmark").setCta().onClick(async () => {
        button.setDisabled(true)
        try {
          const steps = await runBenchmark({
            target: { endpoint: this.endpoint, bucket: this.bucket, region: this.region, credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey } },
            transport, notes: 1_000, noteBytes: 2_048, media: 10, mediaBytes: 2 * 1_024 * 1_024,
            onStep: name => output.setText(`${name}…`),
          })
          output.setText(`Platform: ${Platform.isMobile ? "mobile" : "desktop"}\n\n${formatBenchmark(steps)}`)
        } catch (error) {
          output.setText(`Failed: ${error instanceof Error ? error.message : "unknown error"}`)
        } finally { button.setDisabled(false) }
      }))
      .addButton(button => button.setButtonText("Copy result").onClick(async () => {
        await navigator.clipboard.writeText(output.getText())
        new Notice("Result copied.")
      }))
  }

  override onClose(): void {
    this.secretAccessKey = ""
    this.contentEl.empty()
  }
}

export default class R2SpikePlugin extends Plugin {
  override onload(): void {
    this.addCommand({ id: "run", name: "Open benchmark", callback: () => new BenchmarkModal(this.app).open() })
  }
}
