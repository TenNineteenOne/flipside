/** The app's one on/off switch (styles: .tsw in globals.css). Name it with `aria-labelledby` or `aria-label`. */
export function ToggleSwitch({ checked, onChange, ...rest }: { checked: boolean; onChange: (next: boolean) => void } & Omit<React.ComponentProps<"button">, "onChange" | "type" | "role">) {
  return (
    <button {...rest} type="button" role="switch" aria-checked={checked} className="tsw" onClick={() => onChange(!checked)}>
      <span className="tsw-track" aria-hidden><span className="tsw-knob" /></span>
    </button>
  )
}
