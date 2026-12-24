import { useState, type ClipboardEvent } from "react";
import type { BuilderActions } from "../../api";
import { draftKey, useContractDraft, type DraftStore, type PastedImage } from "./contract-drafts";
import { actionError, MAX_IMAGE_BYTES, submitComment } from "./contract-editing";
import { domId, MODULE_ITEM } from "./contract-model";
import { BusyButton } from "./form-controls";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("No se pudo leer la imagen."));
    reader.readAsDataURL(file);
  });
}

/**
 * Comentario en un endpoint, una tabla o el módulo (`item` null). Se pueden pegar imágenes: se
 * guardan en el borrador y al enviar se suben (`api/images`) y se citan como `![imagen](images/…)`.
 */
export function CommentBox({ session, module, item, label, store, actions, onSent }: {
  session: string;
  module: string;
  item: string | null;
  label: string;
  store: DraftStore;
  actions: BuilderActions;
  onSent?: (message: string) => void;
}) {
  const key = draftKey(session, module, item ?? MODULE_ITEM);
  const [draft, update] = useContractDraft(key, store);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const id = domId("ron-cc", session, module, item ?? MODULE_ITEM);
  const images = draft.images ?? [];

  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.items].filter((entry) => entry.kind === "file" && entry.type.startsWith("image/")).map((entry) => entry.getAsFile()).filter((f): f is File => !!f);
    if (files.length === 0) return;
    if (!event.clipboardData.getData("text")) event.preventDefault();
    void (async () => {
      for (const file of files) {
        const refused = !IMAGE_TYPES.has(file.type) ? "Solo se aceptan imágenes PNG, JPG, GIF o WebP."
          : file.size > MAX_IMAGE_BYTES ? "La imagen es demasiado grande (máximo 8 MB)." : null;
        if (refused) { setError(refused); setStatus(refused); continue; }
        try {
          const image: PastedImage = { dataUrl: await readAsDataUrl(file), type: file.type, size: file.size };
          store.update(key, { images: [...(store.get(key).images ?? []), image] });
          setStatus(`Imagen pegada (${(store.get(key).images ?? []).length}).`);
        } catch (failure) {
          setError(actionError(failure));
        }
      }
    })();
  };

  const send = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus("Enviando…");
    try {
      await submitComment(actions, {
        module, item, text: draft.comment ?? "", images,
        onUploaded: (uploaded) => update({ images: uploaded }),
      });
      update({ comment: "", images: [] });
      setStatus("Comentario enviado.");
      onSent?.("Comentario enviado al agente.");
    } catch (failure) {
      const message = actionError(failure);
      setError(message);
      setStatus(`No se envió: ${message}`);
    } finally {
      setBusy(false);
    }
  };

  return <div className="ron-cc">
    <label htmlFor={id}>{label}</label>
    <textarea
      id={id}
      className="input ron-ce-input"
      rows={3}
      value={draft.comment ?? ""}
      aria-invalid={error ? true : undefined}
      aria-describedby={[error ? `${id}-err` : "", `${id}-hint`].filter(Boolean).join(" ")}
      onChange={(event) => update({ comment: event.target.value })}
      onPaste={paste}
    />
    <p id={`${id}-hint`} className="ron-ce-hint">Puedes pegar imágenes (PNG, JPG, GIF o WebP, hasta 8 MB).</p>
    {images.length > 0 && <ul className="ron-cc-images" aria-label="Imágenes pegadas">
      {images.map((image, i) => <li key={i}>
        <img src={image.dataUrl} alt={`Imagen pegada ${i + 1}`} />
        <button type="button" className="n-btn n-btn-ghost ron-ce-small" onClick={() => update({ images: images.filter((_, j) => j !== i) })}>{`Quitar imagen ${i + 1}`}</button>
      </li>)}
    </ul>}
    {error && <p id={`${id}-err`} className="ron-ce-error">{error}</p>}
    <p className="ron-ce-status" role="status" aria-live="polite">{status}</p>
    <BusyButton busy={busy} className="n-btn n-btn-secondary" onClick={() => void send()}>Enviar comentario</BusyButton>
  </div>;
}
