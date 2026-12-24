import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { FormErrors } from "./endpoint-form";

/**
 * Controles de formulario de la sección: cada uno con su `<label>`, `aria-invalid` y el error
 * enlazado por `aria-describedby`. Sin `style`: todo por clases (CSP del escritorio).
 */

const describedBy = (...ids: Array<string | false | undefined>) => ids.filter(Boolean).join(" ") || undefined;

export function FieldError({ id, error }: { id: string; error?: string }) {
  return error ? <p id={`${id}-err`} className="ron-ce-error">{error}</p> : null;
}

export function TextControl({ id, label, value, onChange, onBlur, error, hint, multiline, rows, placeholder, inputMode, required, mono }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  error?: string;
  hint?: string;
  multiline?: boolean;
  rows?: number;
  placeholder?: string;
  inputMode?: "numeric" | "text";
  required?: boolean;
  mono?: boolean;
}) {
  const props = {
    id,
    className: `input ron-ce-input${mono ? " mono" : ""}`,
    value,
    placeholder,
    required,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy(error && `${id}-err`, hint && `${id}-hint`),
    onBlur,
  };
  return <div className="ron-ce-field">
    <label htmlFor={id}>{label}</label>
    {multiline
      ? <textarea {...props} rows={rows ?? 3} spellCheck={!mono} onChange={(event) => onChange(event.target.value)} />
      : <input {...props} type="text" inputMode={inputMode} spellCheck={!mono} onChange={(event) => onChange(event.target.value)} />}
    {hint && <p id={`${id}-hint`} className="ron-ce-hint">{hint}</p>}
    <FieldError id={id} error={error} />
  </div>;
}

export function SelectControl({ id, label, value, options, onChange, error }: {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<readonly [string, string]>;
  onChange: (value: string) => void;
  error?: string;
}) {
  return <div className="ron-ce-field">
    <label htmlFor={id}>{label}</label>
    <select id={id} className="input ron-ce-input" value={value} aria-invalid={error ? true : undefined} aria-describedby={describedBy(error && `${id}-err`)} onChange={(event) => onChange(event.target.value)}>
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </select>
    <FieldError id={id} error={error} />
  </div>;
}

export function CheckControl({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <div className="ron-ce-check">
    <input id={id} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    <label htmlFor={id}>{label}</label>
  </div>;
}

/** Columna de un editor de filas. */
export type RowColumn<T> =
  | { key: keyof T & string; label: string; kind: "text"; mono?: boolean; inputMode?: "numeric" | "text" }
  | { key: keyof T & string; label: string; kind: "check" }
  | { key: keyof T & string; label: string; kind: "select"; options: ReadonlyArray<readonly [string, string]> };

/**
 * Lista editable de filas (parámetros, campos, errores, tablas, columnas). Cada fila es un grupo con
 * su nombre («Campo 2»); se apila a 320 px y se pone en renglón con espacio.
 */
export function RowsEditor<T extends object>({ id, legend, noun, rows, columns, errors, errorPrefix, onChange, make }: {
  id: string;
  legend: string;
  noun: string;
  rows: T[];
  columns: RowColumn<T>[];
  errors: FormErrors;
  errorPrefix: string;
  onChange: (rows: T[]) => void;
  make: () => T;
}) {
  const set = (index: number, key: string, value: unknown) => onChange(rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  return <fieldset className="ron-ce-rows" id={id}>
    <legend>{legend}</legend>
    {rows.length === 0 && <p className="ron-contract-muted">Ninguno.</p>}
    {rows.map((row, index) => {
      const rowId = `${id}-${index}`;
      const label = `${noun} ${index + 1}`;
      return <fieldset key={index} className="ron-ce-row">
        <legend>{label}</legend>
        {columns.map((column) => {
          const controlId = `${rowId}-${column.key}`;
          const value = (row as Record<string, unknown>)[column.key];
          const error = errors[`${errorPrefix}.${index}.${column.key}`];
          if (column.kind === "check") return <CheckControl key={column.key} id={controlId} label={column.label} checked={value === true} onChange={(v) => set(index, column.key, v)} />;
          if (column.kind === "select") return <SelectControl key={column.key} id={controlId} label={column.label} value={String(value ?? "")} options={column.options} error={error} onChange={(v) => set(index, column.key, v)} />;
          return <TextControl key={column.key} id={controlId} label={column.label} value={String(value ?? "")} mono={column.mono} inputMode={column.inputMode} error={error} onChange={(v) => set(index, column.key, v)} />;
        })}
        <button type="button" className="n-btn n-btn-ghost ron-ce-small" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
          Quitar<span className="ron-sr">{` ${label}`}</span>
        </button>
      </fieldset>;
    })}
    <button type="button" className="n-btn n-btn-secondary ron-ce-small" onClick={() => onChange([...rows, make()])}>{`Agregar ${noun.toLowerCase()}`}</button>
  </fieldset>;
}

/**
 * Botón que no pierde el foco mientras trabaja: no se deshabilita (un `disabled` saca el foco),
 * se marca `aria-disabled` + `aria-busy` y los clics se ignoran.
 */
export function BusyButton({ busy, blocked, className, onClick, children, describedBy: described, type = "button" }: {
  busy: boolean;
  blocked?: boolean;
  className: string;
  onClick?: () => void;
  children: ReactNode;
  describedBy?: string;
  type?: "button" | "submit";
}) {
  return <button
    type={type}
    className={className}
    aria-disabled={busy || blocked ? true : undefined}
    aria-busy={busy ? true : undefined}
    aria-describedby={described}
    onClick={(event) => {
      if (busy || blocked) { event.preventDefault(); return; }
      if (type === "button") onClick?.();
    }}
  >{children}</button>;
}

/**
 * Mueve el foco tras pintar: al primer campo con error del contenedor, o a un elemento dado (el
 * encabezado del conflicto). `request` cambia en cada intento para volver a enfocar.
 */
export function useFocusAfterRender(container: RefObject<HTMLElement | null>) {
  const [request, setRequest] = useState<{ target: "first-error" | string; n: number } | null>(null);
  const pending = useRef(0);
  useEffect(() => {
    if (!request) return;
    const root = container.current;
    if (!root) return;
    const element = request.target === "first-error"
      ? root.querySelector<HTMLElement>("[aria-invalid=\"true\"], .ron-ce-form-error")
      : root.ownerDocument.getElementById(request.target);
    element?.focus();
  }, [request, container]);
  return (target: "first-error" | string) => setRequest({ target, n: ++pending.current });
}
