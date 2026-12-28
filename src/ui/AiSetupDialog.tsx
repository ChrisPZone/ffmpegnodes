import { useEffect, useRef, useState } from "react";
import * as ipc from "../ipc/ffmpeg";
import { AI_PROVIDERS, addressError, aiProvider, isInsecure, modelsUrl, parseModels, type AiProviderId } from "../ai/providers";
import { newId, useGraph } from "../store/graph";

/** The AI service of "Ask AI…": address, token and model. The token goes to the system keychain. */
export function AiSetupDialog({ onClose }: { onClose: () => void }) {
  const saved = useGraph((s) => s.settings.ai);
  const [provider, setProvider] = useState<AiProviderId>(saved?.provider ?? "anthropic");
  const [url, setUrl] = useState(saved?.url ?? aiProvider("anthropic").url);
  const [model, setModel] = useState(saved?.model ?? aiProvider("anthropic").model);
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [models, setModels] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const request = useRef<string>(undefined);
  const p = aiProvider(provider);

  // a token belongs to the server it was entered for
  useEffect(() => {
    let live = true;
    setHasToken(false);
    const t = setTimeout(() => void ipc.aiHasToken(url).then((h) => live && setHasToken(h), () => {}), 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [url]);
  useEffect(() => () => void (request.current && ipc.aiCancel(request.current)), []);

  const pick = (id: AiProviderId) => {
    const next = aiProvider(id);
    setProvider(id);
    setUrl(saved?.provider === id ? saved.url : next.url);
    setModel(saved?.provider === id ? saved.model : next.model);
    setToken("");
    setModels(undefined);
    setError(undefined);
  };

  const loadModels = async () => {
    const id = newId("ai");
    request.current = id;
    setBusy(true);
    setError(undefined);
    try {
      const r = await ipc.aiRequest(id, modelsUrl(p.protocol, url), p.protocol, undefined, token);
      const list = parseModels(r.status, r.body);
      setModels(list);
      if (!list.length) setError("The service has no models.");
      else if (!model && list.length === 1) setModel(list[0]);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    const wrong = addressError(url);
    if (wrong) return setError(wrong);
    const st = useGraph.getState();
    setBusy(true);
    setError(undefined);
    try {
      const kept = token.trim() ? await ipc.aiSetToken(url, token) : true;
      st.setAi({ provider, url: url.trim(), model: model.trim() });
      if (!kept) st.showToast("The system keychain is not available. The token is kept until you close the app.");
      onClose();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };

  const removeToken = async () => {
    try {
      await ipc.aiSetToken(url, "");
      setHasToken(false);
    } catch (e) {
      setError(messageOf(e));
    }
  };

  return (
    <div className="modal-backdrop" onClick={(e) => e.stopPropagation()}>
      <div className="modal ai-setup" role="dialog" aria-label="AI setup">
        <h3>AI setup</h3>
        <label className="field">
          <span className="field-label">Service</span>
          <select value={provider} onChange={(e) => pick(e.target.value as AiProviderId)}>
            {AI_PROVIDERS.map((x) => (
              <option key={x.id} value={x.id}>{x.label}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Address</span>
          <input type="text" spellCheck={false} value={url} placeholder="https://…/v1" onChange={(e) => { setUrl(e.target.value); setModels(undefined); }} />
        </label>
        <label className="field">
          <span className="field-label">Token</span>
          <span className="field-control">
            <input
              type="password"
              autoComplete="off"
              value={token}
              placeholder={hasToken ? "Saved. Type to replace it" : p.local ? "Not needed" : "API key"}
              onChange={(e) => setToken(e.target.value)}
            />
            {hasToken && <button type="button" onClick={() => void removeToken()}>Remove</button>}
          </span>
        </label>
        <label className="field">
          <span className="field-label">Model</span>
          <span className="field-control">
            <input type="text" spellCheck={false} list="ai-models" value={model} onChange={(e) => setModel(e.target.value)} />
            <button type="button" disabled={busy || !url.trim()} onClick={() => void loadModels()}>{busy ? "Loading…" : "Load models"}</button>
          </span>
        </label>
        <datalist id="ai-models">
          {models?.map((m) => <option key={m} value={m} />)}
        </datalist>
        {models && models.length > 0 && <p className="muted small">{models.length === 1 ? "1 model" : `${models.length} models`} found. Click into the Model field to pick one.</p>}
        {isInsecure(url) && <p className="warning-text small">This address is not encrypted. Others could read your token and requests.</p>}
        {error && <p className="error-text">{error}</p>}
        <p className="muted small">The token is stored in your system's keychain and only sent to this address.{p.local ? "" : " The service may charge for requests."}</p>
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !url.trim() || !model.trim()} onClick={() => void save()}>Save</button>
        </div>
      </div>
    </div>
  );
}

/** Tauri rejects with strings, everything else with an Error. */
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
