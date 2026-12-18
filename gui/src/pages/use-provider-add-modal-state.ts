import { useCallback, useState } from "react";
import type { AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";

export function useProviderAddModalState(canManageProviders: boolean) {
  const [adding, setAdding] = useState(false);
  const [addIntent, setAddIntent] = useState<AddProviderIntent | null>(null);

  const openAddModal = useCallback(
    (intent: AddProviderIntent | null = null) => {
      if (!canManageProviders) return;
      setAddIntent(intent);
      setAdding(true);
    },
    [canManageProviders],
  );

  const closeAddModal = useCallback(() => {
    setAdding(false);
    setAddIntent(null);
  }, []);

  return { adding, addIntent, openAddModal, closeAddModal };
}
