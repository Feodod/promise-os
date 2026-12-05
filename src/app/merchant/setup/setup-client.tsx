"use client";

import { useState } from "react";
import { CatalogList, CurrentTenantEditor } from "./current-tenant";
import { SetupWizard } from "./wizard";

export function SetupClient() {
  // Bumped whenever the wizard creates a tenant, imports a catalog or changes the MCP token, so the blocks above re-fetch.
  const [reloadKey, setReloadKey] = useState(0);
  const bump = () => setReloadKey((k) => k + 1);
  return (
    <div className="space-y-6">
      <CurrentTenantEditor reloadKey={reloadKey} />
      <CatalogList reloadKey={reloadKey} />
      <SetupWizard onTenantChanged={bump} />
    </div>
  );
}
