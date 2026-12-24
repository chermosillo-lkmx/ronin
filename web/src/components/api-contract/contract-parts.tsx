import { builderImageUrl } from "../../api";
import type { BuilderComment, BuilderField, BuilderHistoryEntry } from "../../types";
import { builderUrl, changeAuthor, commentAuthor } from "./contract-model";
import { diffSpecs, diffValueText, type RowKind } from "./spec-diff";

/** Marca de diferencia: el signo se ve, el texto lo lee el lector de pantalla. Nunca sólo color. */
const MARK: Record<Exclude<RowKind, "same">, [string, string]> = {
  added: ["+", "agregado"],
  removed: ["−", "quitado"],
  changed: ["~", "cambiado"],
};

export function DiffMark({ kind }: { kind: RowKind }) {
  if (kind === "same") return null;
  const [sign, label] = MARK[kind];
  return <span className={`ron-contract-mark ${kind}`}><span aria-hidden="true">{sign}</span><span className="ron-sr">{label}</span></span>;
}

/** Enlace externo al builder: `target="_blank"` lo saca el shell del escritorio (setWindowOpenHandler). */
export function BuilderLink({ module, item, label }: { module: string; item?: string; label: string }) {
  return <a className="ron-contract-builder-link" href={builderUrl(module, item)} target="_blank" rel="noreferrer">Abrir en el builder<span className="ron-sr">{` (${label})`}</span></a>;
}

export function FieldList({ fields }: { fields: readonly BuilderField[] | undefined }) {
  if (!fields?.length) return null;
  return <ul className="ron-contract-fields">
    {fields.map((field) => <li key={field.name}>
      <code>{field.name}</code>
      <span className="ron-contract-type">{field.type}</span>
      {field.required && <em>requerido</em>}
      {field.description && <small>{field.description}</small>}
    </li>)}
  </ul>;
}

export function JsonExample({ value, label }: { value: unknown; label: string }) {
  if (value === undefined) return null;
  return <pre className="ron-contract-json" tabIndex={0} aria-label={label}>{JSON.stringify(value, null, 2)}</pre>;
}

const IMAGE_MARK = /!\[imagen\]\(images\/([0-9a-f]{16}\.(?:png|jpg|gif|webp))\)/g;

/** Texto de un comentario; las imágenes pegadas (`![imagen](images/<nombre>)`) se ven por el proxy. */
function CommentText({ text }: { text: string }) {
  const parts: Array<string | { image: string }> = [];
  let last = 0;
  for (const match of text.matchAll(IMAGE_MARK)) {
    if (match.index! > last) parts.push(text.slice(last, match.index));
    parts.push({ image: match[1]! });
    last = match.index! + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <p>{parts.map((part, i) => typeof part === "string" ? part
    : <img key={i} className="ron-contract-shot" src={builderImageUrl(part.image)} alt="Imagen adjunta al comentario" loading="lazy" />)}</p>;
}

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function CommentList({ comments }: { comments: readonly BuilderComment[] }) {
  if (!comments.length) return <p className="ron-contract-muted">Sin comentarios.</p>;
  return <ol className="ron-contract-thread">
    {comments.map((comment) => <li key={comment.id} className={comment.author === "david" ? "is-cesar" : "is-agent"}>
      <span className="ron-contract-thread-meta">
        <b>{commentAuthor(comment.author)}</b>
        {comment.at && <time dateTime={comment.at}>{when(comment.at)}</time>}
        {comment.author === "david" && !comment.handled && <span className="ron-contract-tag">sin respuesta</span>}
      </span>
      <CommentText text={comment.text} />
    </li>)}
  </ol>;
}

/** Diferencias con la revisión anterior, con la nota del cambio y quién la hizo. */
export function RevisionDiff({ previous, spec, revision, note, history }: {
  previous: unknown;
  spec: unknown;
  revision: number;
  note?: string;
  history: readonly BuilderHistoryEntry[];
}) {
  const diffs = diffSpecs(previous, spec);
  return <section className="ron-contract-revdiff">
    <h5>{`Cambios de la revisión ${revision}`}</h5>
    <p className="ron-contract-note">{`Por ${changeAuthor(history)}: ${note?.trim() || "sin nota"}`}</p>
    {diffs.length === 0
      ? <p className="ron-contract-muted">Sin diferencias de forma con la revisión anterior.</p>
      : <ul className="ron-contract-diff">
        {diffs.map((diff) => <li key={`${diff.kind}:${diff.path}`} className={diff.kind}>
          <DiffMark kind={diff.kind} />
          <code>{diff.path || "todo"}</code>
          {diff.before !== undefined && <span className="ron-contract-before"><span className="ron-sr">antes: </span>{diffValueText(diff.before)}</span>}
          {diff.after !== undefined && <span className="ron-contract-after"><span className="ron-sr">ahora: </span>{diffValueText(diff.after)}</span>}
        </li>)}
      </ul>}
  </section>;
}
