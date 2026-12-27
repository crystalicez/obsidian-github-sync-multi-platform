import { Setting } from "obsidian"

export interface SettingField {
  inputEl: { type: string; value: string; min?: string }
  type(value: string): void
}

/** Lets a test fill in the fields of a settings page by name. The shared stub only draws names and texts. */
export function recordSettingFields(): Map<string, SettingField> {
  const fields = new Map<string, SettingField>()
  const prototype = Setting.prototype as unknown as Record<string, any>
  const { setName } = prototype
  prototype["setName"] = function (this: { fieldName: string }, name: string) {
    this.fieldName = name
    return setName.call(this, name)
  }
  const add = function (this: { fieldName: string }, build: (control: Record<string, unknown>) => void) {
    let change: (value: string) => void = () => {}
    const inputEl = { type: "text", value: "" }
    const control = {
      inputEl,
      setPlaceholder: () => control,
      addOption: () => control,
      setValue(value: string) { inputEl.value = value; return control },
      onChange(handler: (value: string) => void) { change = handler; return control },
    }
    build(control)
    fields.set(this.fieldName, { inputEl, type(value) { inputEl.value = value; change(value) } })
    return this
  }
  for (const method of ["addText", "addTextArea", "addDropdown", "addToggle"]) prototype[method] = add
  return fields
}
