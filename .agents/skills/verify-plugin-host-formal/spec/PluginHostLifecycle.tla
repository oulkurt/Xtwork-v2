---- MODULE PluginHostLifecycle ----
EXTENDS Naturals

CONSTANTS CrashThreshold, MaxInvokes

VARIABLES
  inHost,
  dirPresent,
  enabled,
  snapState,
  hasWorker,
  crashes,
  declaresFolder,
  folderBound,
  grantedFolder,
  pendingCaps,
  toolConfirm,
  opLock,
  invPc,
  invCount,
  invCallApproved,
  relPc,
  relMode,
  uniPc,
  workerLeaked,
  invokedWhileUninstalled,
  invokedUnconfirmed,
  dirResurrected

vars == <<
  inHost, dirPresent, enabled, snapState, hasWorker, crashes,
  declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
  opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
  workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
>>

Init ==
  /\ inHost = TRUE
  /\ dirPresent = TRUE
  /\ enabled = TRUE
  /\ snapState = "stopped"
  /\ hasWorker = FALSE
  /\ crashes = 0
  /\ declaresFolder = TRUE
  /\ folderBound = TRUE
  /\ grantedFolder = TRUE
  /\ pendingCaps = FALSE
  /\ toolConfirm = FALSE
  /\ opLock = "none"
  /\ invPc = "idle"
  /\ invCount = 0
  /\ invCallApproved = FALSE
  /\ relPc = "idle"
  /\ relMode = "none"
  /\ uniPc = "idle"
  /\ workerLeaked = FALSE
  /\ invokedWhileUninstalled = FALSE
  /\ invokedUnconfirmed = FALSE
  /\ dirResurrected = FALSE

DispatchToolCheck ==
  /\ invPc = "idle"
  /\ invCount < MaxInvokes
  /\ inHost
  /\ enabled
  /\ snapState # "failed"
  /\ (~toolConfirm \/ invCallApproved)
  /\ invPc' = "checked"
  /\ invCount' = invCount + 1
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

InvokeRejectAfterLock ==
  /\ invPc = "checked"
  /\ opLock = "none"
  /\ (~inHost \/ ~enabled \/ snapState = "failed" \/ (toolConfirm /\ ~invCallApproved))
  /\ invPc' = "idle"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

InvokeEnterAndStart ==
  /\ invPc = "checked"
  /\ opLock = "none"
  /\ inHost
  /\ enabled
  /\ snapState # "failed"
  /\ (~toolConfirm \/ invCallApproved)
  /\ opLock' = "invoke"
  /\ invPc' = "running"
  /\ hasWorker' = TRUE
  /\ snapState' = "running"
  /\ workerLeaked' = (workerLeaked \/ ~inHost)
  /\ invokedWhileUninstalled' = (invokedWhileUninstalled \/ ~inHost)
  /\ invokedUnconfirmed' = (invokedUnconfirmed \/ (toolConfirm /\ ~invCallApproved))
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       invCount, invCallApproved, relPc, relMode, uniPc, dirResurrected
     >>

InvokeFinishOk ==
  /\ invPc = "running"
  /\ opLock = "invoke"
  /\ opLock' = "none"
  /\ invPc' = "idle"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

InvokeFinishCrash ==
  /\ invPc = "running"
  /\ opLock = "invoke"
  /\ opLock' = "none"
  /\ invPc' = "idle"
  /\ hasWorker' = FALSE
  /\ crashes' = IF crashes < CrashThreshold THEN crashes + 1 ELSE CrashThreshold
  /\ snapState' = IF crashes + 1 >= CrashThreshold THEN "failed" ELSE "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

ReloadStageRequireConfirm ==
  /\ relPc = "idle"
  /\ inHost
  /\ relPc' = "staged"
  /\ relMode' = "requireConfirm"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

ReloadStageAddCap ==
  /\ relPc = "idle"
  /\ inHost
  /\ relPc' = "staged"
  /\ relMode' = "addCap"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

ReloadRejectUninstalled ==
  /\ relPc = "staged"
  /\ opLock = "none"
  /\ ~inHost
  /\ relPc' = "done"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

ReloadCommit ==
  /\ relPc = "staged"
  /\ opLock = "none"
  /\ inHost
  /\ hasWorker' = FALSE
  /\ dirPresent' = TRUE
  /\ dirResurrected' = (dirResurrected \/ ~inHost)
  /\ pendingCaps' = IF relMode = "addCap" THEN TRUE ELSE pendingCaps
  /\ toolConfirm' = IF relMode = "requireConfirm" THEN TRUE ELSE toolConfirm
  /\ enabled' = IF (relMode = "addCap") \/ pendingCaps \/ (declaresFolder /\ ~folderBound) THEN FALSE ELSE enabled
  /\ crashes' = 0
  /\ snapState' = "stopped"
  /\ relPc' = "done"
  /\ UNCHANGED <<
       inHost, declaresFolder, folderBound, grantedFolder,
       opLock, invPc, invCount, invCallApproved, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed
     >>

UninstallLookup ==
  /\ uniPc = "idle"
  /\ inHost
  /\ uniPc' = "checked"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

UninstallCommit ==
  /\ uniPc = "checked"
  /\ opLock = "none"
  /\ hasWorker' = FALSE
  /\ inHost' = FALSE
  /\ enabled' = FALSE
  /\ dirPresent' = FALSE
  /\ uniPc' = "done"
  /\ UNCHANGED <<
       snapState, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetEnabledFalse ==
  /\ inHost
  /\ opLock = "none"
  /\ enabled
  /\ hasWorker' = FALSE
  /\ enabled' = FALSE
  /\ crashes' = 0
  /\ snapState' = "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetEnabledTrue ==
  /\ inHost
  /\ opLock = "none"
  /\ (~enabled \/ snapState = "failed")
  /\ ~pendingCaps
  /\ (~declaresFolder \/ (folderBound /\ grantedFolder))
  /\ enabled' = TRUE
  /\ crashes' = 0
  /\ snapState' = IF hasWorker THEN "running" ELSE "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, hasWorker, declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetEnabledApprove ==
  /\ inHost
  /\ opLock = "none"
  /\ pendingCaps
  /\ (~declaresFolder \/ (folderBound /\ grantedFolder))
  /\ pendingCaps' = FALSE
  /\ enabled' = TRUE
  /\ crashes' = 0
  /\ snapState' = IF hasWorker THEN "running" ELSE "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, hasWorker, declaresFolder, folderBound, grantedFolder, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetEnabledApproveWithoutFolder ==
  /\ inHost
  /\ opLock = "none"
  /\ pendingCaps
  /\ declaresFolder
  /\ (~folderBound \/ ~grantedFolder)
  /\ pendingCaps' = FALSE
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, snapState, hasWorker, crashes,
       declaresFolder, folderBound, grantedFolder, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetFolderClear ==
  /\ inHost
  /\ opLock = "none"
  /\ declaresFolder
  /\ folderBound
  /\ hasWorker' = FALSE
  /\ folderBound' = FALSE
  /\ grantedFolder' = FALSE
  /\ enabled' = FALSE
  /\ snapState' = "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, crashes, declaresFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

SetFolderBind ==
  /\ inHost
  /\ opLock = "none"
  /\ declaresFolder
  /\ ~folderBound
  /\ hasWorker' = FALSE
  /\ folderBound' = TRUE
  /\ grantedFolder' = TRUE
  /\ snapState' = "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, crashes, declaresFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

EvictIdleWorker ==
  /\ inHost
  /\ opLock = "none"
  /\ hasWorker
  /\ hasWorker' = FALSE
  /\ snapState' = IF snapState = "failed" THEN "failed" ELSE "stopped"
  /\ UNCHANGED <<
       inHost, dirPresent, enabled, crashes,
       declaresFolder, folderBound, grantedFolder, pendingCaps, toolConfirm,
       opLock, invPc, invCount, invCallApproved, relPc, relMode, uniPc,
       workerLeaked, invokedWhileUninstalled, invokedUnconfirmed, dirResurrected
     >>

TerminalDone ==
  /\ ~inHost
  /\ invPc = "idle"
  /\ relPc \in {"idle", "done"}
  /\ uniPc = "done"
  /\ UNCHANGED vars

Next ==
  \/ DispatchToolCheck
  \/ InvokeRejectAfterLock
  \/ InvokeEnterAndStart
  \/ InvokeFinishOk
  \/ InvokeFinishCrash
  \/ ReloadStageRequireConfirm
  \/ ReloadStageAddCap
  \/ ReloadRejectUninstalled
  \/ ReloadCommit
  \/ UninstallLookup
  \/ UninstallCommit
  \/ SetEnabledFalse
  \/ SetEnabledTrue
  \/ SetEnabledApprove
  \/ SetEnabledApproveWithoutFolder
  \/ SetFolderClear
  \/ SetFolderBind
  \/ EvictIdleWorker
  \/ TerminalDone

Spec == Init /\ [][Next]_vars

NoRunningWithoutFolderGrant ==
  (inHost /\ declaresFolder /\ (~folderBound \/ ~grantedFolder)) => (~enabled /\ ~hasWorker)

NoEnabledWithPendingCaps ==
  (inHost /\ pendingCaps) => (~enabled /\ ~hasWorker)

NoOrphanedWorkerWhenDisabledOrFailed ==
  (inHost /\ (~enabled \/ snapState = "failed")) => ~hasWorker

NoInvokeWhenDisabledOrFailed ==
  (invPc = "running" /\ inHost) => (enabled /\ snapState # "failed")

NoInvokeAfterUninstall ==
  ~invokedWhileUninstalled /\ ~workerLeaked

NoReloadResurrectionAfterUninstall ==
  ~dirResurrected

NoUnconfirmedToolExecution ==
  ~invokedUnconfirmed

====
