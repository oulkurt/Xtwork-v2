export const title = "Plugin host concurrent lifecycle and capability isolation";

export const state = (v) => {
  if (v.invokedWhileUninstalled || v.workerLeaked) return "Zombie worker after uninstall";
  if (v.dirResurrected) return "Uninstalled files resurrected by reload";
  if (v.invokedUnconfirmed) return "Unconfirmed tool executed";
  if (!v.inHost) return "Uninstalled";
  if (v.invPc === "running") return "Running tool call";
  if (v.snapState === "failed") return "Circuit-broken failed";
  if (!v.folderBound) return "Folder unbound and disabled";
  if (v.pendingCaps) return "Pending capability approval";
  if (!v.enabled) return "Disabled";
  if (v.hasWorker) return "Enabled with live worker";
  return "Enabled idle";
};

export const group = (v) => {
  if (v.invokedWhileUninstalled || v.workerLeaked || v.dirResurrected || v.invokedUnconfirmed) {
    return "Broken";
  }
  if (!v.inHost) return "Removed";
  if (v.invPc === "running" || v.hasWorker) return "Active";
  return "Idle";
};

export const colors = {
  Idle: "blue",
  Active: "teal",
  Removed: "tan",
  Broken: "pink",
};

export const step = (action, from, to) => {
  switch (action) {
    case "DispatchToolCheck":
      return "tool call passes pre-lock check";
    case "InvokeRejectAfterLock":
      return "tool call rejected after lock";
    case "InvokeEnterAndStart":
      if (!to.inHost) return "queued tool call starts worker on uninstalled plugin";
      if (to.invokedUnconfirmed) return "queued tool call runs after confirm:true reload";
      return "tool call enters worker";
    case "InvokeFinishOk":
      return "tool call completes";
    case "InvokeFinishCrash":
      return to.snapState === "failed" ? "worker crashes past circuit breaker" : "worker crashes and stops";
    case "ReloadStageRequireConfirm":
      return "reload stages manifest requiring confirm";
    case "ReloadStageAddCap":
      return "reload stages manifest adding new capability";
    case "ReloadRejectUninstalled":
      return "reload rejected after uninstall";
    case "ReloadCommit":
      if (!to.inHost) return "reload swaps files back after uninstall";
      return to.pendingCaps ? "reload pauses plugin pending approval" : "reload commits new manifest";
    case "UninstallLookup":
      return "uninstall looks up plugin";
    case "UninstallCommit":
      return "uninstall removes plugin and files";
    case "SetEnabledFalse":
      return "user disables plugin";
    case "SetEnabledTrue":
      return "user enables plugin";
    case "SetEnabledApprove":
      return "user approves capabilities and enables";
    case "SetEnabledApproveWithoutFolder":
      return "user approves capabilities while folder unbound";
    case "SetFolderClear":
      return "user clears bound folder";
    case "SetFolderBind":
      return "user binds folder";
    case "EvictIdleWorker":
      return "idle reaper evicts worker";
    case "TerminalDone":
      return "remains uninstalled";
    default:
      return action;
  }
};
