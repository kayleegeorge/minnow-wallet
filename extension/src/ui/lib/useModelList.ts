import { useRef, useState } from 'react';
import { sendUiRpc, type UiRpcRequest } from '../../shared/rpc.js';

type ModelQuery = Extract<UiRpcRequest, { type: 'LIST_MODELS' }>;

export function useModelList() {
  const generation = useRef(0);
  const [models, setModels] = useState<Array<{ id: string; label: string }> | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  function reset() {
    // Don't show a late response after switching keys or editing the endpoint.
    generation.current++;
    setModels(null);
    setLoading(false);
    setFailed(false);
  }

  async function load(query: ModelQuery) {
    const current = ++generation.current;
    setLoading(true);
    setFailed(false);
    try {
      const list = await sendUiRpc(query);
      if (generation.current !== current) return;
      if (list.length) setModels(list);
      else setFailed(true);
    } catch {
      if (generation.current === current) setFailed(true);
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }

  return { models, loading, failed, load, reset };
}
