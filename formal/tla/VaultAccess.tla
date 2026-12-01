--------------------------- MODULE VaultAccess ---------------------------
(***************************************************************************)
(* Can every device always get back to a vault it can sync, whatever      *)
(* happened to the vault-lock and the vault folder on the cloud?           *)
(* (src/services/vault-lock-service.ts, the checks before a sync in        *)
(* src/sync-manager/sync-manager.ts and sync-coordinator.ts, the unlock /  *)
(* recovery dialogs of the add-on, the recovery choices of Vault Syncer.)  *)
(*                                                                         *)
(* The cloud holds one vault folder (or none). Its files are encrypted     *)
(* with a key, or plain (key 0): `files` is the set of keys its files      *)
(* use. The vault-lock wraps one key ("ok"), is unreadable ("bad", same    *)
(* bytes damaged: no password opens it), or is missing ("none").           *)
(*                                                                         *)
(* A device has the add-on mode on or off (`en`), the key it unlocked      *)
(* (`ul`, 0: locked) and its own copy of the vault-lock (`cp`, the key it  *)
(* wraps, 0: none). The user remembers passwords (`pw`) and keeps recovery *)
(* codes (`code`), both as the keys they open.                             *)
(*                                                                         *)
(* Faults (at most MaxFaults): the user or another tool deletes the vault  *)
(* folder or the vault-lock, the lock gets damaged, an app restarts (the   *)
(* unlocked key is gone). The user also starts a conversion or stops the   *)
(* add-on at will (at most MaxChoices).                                    *)
(*                                                                         *)
(* Flags select the code:                                                  *)
(*   CopyRestore  locked devices may put their own copy of the lock back   *)
(*                when the cloud has none or a damaged one                 *)
(*   VerifyCode   a recovery code is accepted only when it opens the       *)
(*                vault's files (or there are none)                        *)
(*   Rebuild      a locked device may build the vault anew from its own    *)
(*                files: with a new password, or without the add-on        *)
(*   AskPlain     a device in add-on mode that finds a plain vault and no  *)
(*                lock asks the user (follow, i.e. stop here, or convert   *)
(*                again) instead of putting its copy of the lock back      *)
(*   KeyCheck     an unlocked device that finds the vault's files under    *)
(*                another key (the vault was built anew elsewhere) locks   *)
(*                itself before it uploads anything                        *)
(*   LostLock     a device without add-on mode that finds encrypted files  *)
(*                and no lock treats the vault as an add-on vault whose    *)
(*                lock is missing (instead of reading the files as plain)  *)
(*   StopAction   an unlocked device can stop the add-on (the vault is     *)
(*                decrypted)                                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Devs, MaxKey, MaxFaults, MaxChoices,
          CopyRestore, VerifyCode, Rebuild, AskPlain, KeyCheck, LostLock, StopAction

VARIABLES
    exists,   \* the vault folder is on the cloud
    files,    \* keys the vault's files are encrypted with (0: plain)
    lock,     \* [st |-> "none" | "ok" | "bad", key |-> k]
    en, ul, cp,
    pw, code, \* what the user can open
    nextKey,  \* the next new master key
    faults, choices,
    garbage,  \* a device read encrypted files as plain notes
    needless  \* the vault was rebuilt while its files could still be opened

vars == <<exists, files, lock, en, ul, cp, pw, code, nextKey, faults, choices, garbage, needless>>

Keys == 1..MaxKey
NoLock == [st |-> "none", key |-> 0]
OkLock(k) == [st |-> "ok", key |-> k]

TypeOK ==
    /\ exists \in BOOLEAN
    /\ files \subseteq ({0} \cup Keys)
    /\ lock.st \in {"none", "ok", "bad"}
    /\ en \in [Devs -> BOOLEAN]
    /\ ul \in [Devs -> {0} \cup Keys]
    /\ cp \in [Devs -> {0} \cup Keys]

\* An existing add-on vault (key 1) or a plain one; every device in step
Init ==
    \/ /\ exists = TRUE /\ files = {1} /\ lock = OkLock(1)
       /\ en = [d \in Devs |-> TRUE]
       /\ ul \in [Devs -> {0, 1}]
       /\ cp \in [Devs -> {0, 1}]
       /\ \A d \in Devs : ul[d] = 1 => cp[d] = 1
       /\ pw \in SUBSET {1}
       /\ code \in SUBSET {1}
       /\ nextKey = 2
    \/ /\ exists = TRUE /\ files = {0} /\ lock = NoLock
       /\ en = [d \in Devs |-> FALSE]
       /\ ul = [d \in Devs |-> 0]
       /\ cp = [d \in Devs |-> 0]
       /\ pw = {} /\ code = {}
       /\ nextKey = 1
    /\ faults = 0 /\ choices = 0 /\ garbage = FALSE /\ needless = FALSE

----------------------------------------------------------------------------
(* Faults *)

DeleteFolder ==
    /\ faults < MaxFaults /\ exists
    /\ exists' = FALSE /\ files' = {} /\ lock' = NoLock
    /\ faults' = faults + 1
    /\ UNCHANGED <<en, ul, cp, pw, code, nextKey, choices, garbage, needless>>

DeleteLock ==
    /\ faults < MaxFaults /\ lock.st # "none"
    /\ lock' = NoLock /\ faults' = faults + 1
    /\ UNCHANGED <<exists, files, en, ul, cp, pw, code, nextKey, choices, garbage, needless>>

DamageLock ==
    /\ faults < MaxFaults /\ lock.st = "ok"
    /\ lock' = [lock EXCEPT !.st = "bad"] /\ faults' = faults + 1
    /\ UNCHANGED <<exists, files, en, ul, cp, pw, code, nextKey, choices, garbage, needless>>

Restart(d) ==
    /\ faults < MaxFaults /\ ul[d] # 0
    /\ ul' = [ul EXCEPT ![d] = 0] /\ faults' = faults + 1
    /\ UNCHANGED <<exists, files, lock, en, cp, pw, code, nextKey, choices, garbage, needless>>

Fault == DeleteFolder \/ DeleteLock \/ DamageLock \/ \E d \in Devs : Restart(d)

----------------------------------------------------------------------------
(* The sync of device d (automatic). Each case is one sync cycle.         *)

Encrypted == files \ {0}

SyncPlain(d) ==
    /\ ~en[d]
    /\ \/ /\ lock.st # "none"                   \* converted elsewhere: add-on mode on, locked
          /\ en' = [en EXCEPT ![d] = TRUE] /\ ul' = [ul EXCEPT ![d] = 0]
          /\ UNCHANGED <<exists, files, garbage, needless>>
       \/ /\ lock.st = "none" /\ ~exists        \* (re)creates the vault folder
          /\ exists' = TRUE /\ files' = {0}
          /\ UNCHANGED <<en, ul, garbage, needless>>
       \/ /\ lock.st = "none" /\ exists /\ Encrypted = {}
          /\ files' = {0}
          /\ UNCHANGED <<exists, en, ul, garbage, needless>>
       \/ /\ lock.st = "none" /\ exists /\ Encrypted # {}
          /\ IF LostLock
             THEN /\ en' = [en EXCEPT ![d] = TRUE] /\ ul' = [ul EXCEPT ![d] = 0]
                  /\ UNCHANGED <<exists, files, garbage, needless>>
             ELSE /\ garbage' = TRUE /\ files' = files \cup {0}
                  /\ UNCHANGED <<exists, en, ul>>
    /\ UNCHANGED <<lock, cp, pw, code, nextKey, faults, choices, needless>>

\* Unlocked with key k
SyncAddon(d) ==
    LET k == ul[d] IN
    /\ en[d] /\ k # 0
    /\ \/ /\ ~exists                            \* the folder was rebuilt: the lock goes back from the copy
          /\ exists' = TRUE /\ files' = {k} /\ lock' = OkLock(k)
          /\ UNCHANGED ul
       \/ /\ exists /\ lock = OkLock(k) /\ (~KeyCheck \/ files \subseteq {k})
          /\ files' = files \cup {k}
          /\ UNCHANGED <<exists, lock, ul>>
       \/ /\ exists /\ lock.st = "bad" /\ lock.key = k /\ (~KeyCheck \/ files \subseteq {k})
          /\ files' = files \cup {k}           \* the lock is not read while unlocked
          /\ UNCHANGED <<exists, lock, ul>>
       \/ /\ exists /\ lock.st = "none"           \* puts its copy of the lock back
          \* (AskPlain / KeyCheck: stops instead; the user decides, see Recover)
          /\ ~((AskPlain /\ 0 \in files) \/ (KeyCheck /\ ~(Encrypted \subseteq {k})))
          /\ lock' = OkLock(k) /\ files' = files \cup {k}
          /\ UNCHANGED <<exists, ul>>
       \/ /\ exists /\ lock.st = "none" /\ KeyCheck /\ ~(Encrypted \subseteq {k})
          /\ ul' = [ul EXCEPT ![d] = 0]           \* files of another key: locked, nothing uploaded
          /\ UNCHANGED <<exists, files, lock>>
       \/ /\ exists /\ lock.st # "none" /\ lock.key # k
          /\ IF KeyCheck
             THEN /\ ul' = [ul EXCEPT ![d] = 0]  \* another key: locked, asked for the password
                  /\ UNCHANGED <<exists, files, lock>>
             ELSE /\ files' = files \cup {k}
                  /\ UNCHANGED <<exists, lock, ul>>
    /\ UNCHANGED <<en, cp, pw, code, nextKey, faults, choices, garbage, needless>>

Sync(d) == SyncPlain(d) \/ SyncAddon(d)

----------------------------------------------------------------------------
(* What the user can do on device d *)

Unlock(d) ==
    /\ en[d] /\ ul[d] = 0 /\ lock.st = "ok" /\ lock.key \in pw
    /\ ul' = [ul EXCEPT ![d] = lock.key] /\ cp' = [cp EXCEPT ![d] = lock.key]
    /\ UNCHANGED <<exists, files, lock, en, pw, code, nextKey, faults, choices, garbage, needless>>

\* The recovery code: a new lock with it (and a new password)
RecoverCode(d) ==
    /\ en[d] /\ ul[d] = 0
    /\ \E c \in code :
        /\ VerifyCode => Encrypted \subseteq {c}
        /\ VerifyCode => 0 \notin files
        /\ lock' = OkLock(c) /\ ul' = [ul EXCEPT ![d] = c] /\ cp' = [cp EXCEPT ![d] = c]
        /\ pw' = pw \cup {c}
        /\ exists' = TRUE
    /\ UNCHANGED <<files, en, code, nextKey, faults, choices, garbage, needless>>

\* The copy of the lock kept on this device goes back (the password is asked next)
RestoreCopy(d) ==
    /\ CopyRestore /\ en[d] /\ ul[d] = 0 /\ cp[d] # 0
    /\ lock.st # "ok" \/ lock.key # cp[d]
    /\ lock.st # "ok"                          \* a readable lock of another key is not replaced
    /\ Encrypted \subseteq {cp[d]} /\ 0 \notin files
    /\ lock' = OkLock(cp[d]) /\ exists' = TRUE
    /\ UNCHANGED <<files, en, ul, cp, pw, code, nextKey, faults, choices, garbage, needless>>

\* The vault's files could still be opened: by a device that is unlocked with
\* their key, with a recovery code, or with the password and a lock (the vault's
\* or a device's copy)
Openable ==
    \E k \in Encrypted :
        \/ \E e \in Devs : ul[e] = k
        \/ k \in code
        \/ k \in pw /\ (lock = OkLock(k) \/ \E e \in Devs : cp[e] = k)

\* The vault is built anew from this device's files (the vault's old files are given up)
RebuildAddon(d) ==
    /\ Rebuild /\ nextKey <= MaxKey
    /\ exists' = TRUE /\ files' = {nextKey} /\ lock' = OkLock(nextKey)
    /\ en' = [en EXCEPT ![d] = TRUE] /\ ul' = [ul EXCEPT ![d] = nextKey] /\ cp' = [cp EXCEPT ![d] = nextKey]
    /\ pw' = pw \cup {nextKey} /\ code' \in {code, code \cup {nextKey}}
    /\ nextKey' = nextKey + 1
    /\ needless' = (needless \/ Openable)
    /\ UNCHANGED <<faults, choices, garbage>>

RebuildPlain(d) ==
    /\ Rebuild
    /\ exists' = TRUE /\ files' = {0} /\ lock' = NoLock
    /\ en' = [en EXCEPT ![d] = FALSE] /\ ul' = [ul EXCEPT ![d] = 0]
    /\ needless' = (needless \/ Openable)
    /\ UNCHANGED <<cp, pw, code, nextKey, faults, choices, garbage>>

\* Showing the recovery code on a device that is unlocked (the existing feature)
ExportCode(d) ==
    /\ ul[d] # 0 /\ ul[d] \notin code
    /\ code' = code \cup {ul[d]}
    /\ UNCHANGED <<exists, files, lock, en, ul, cp, pw, nextKey, faults, choices, garbage, needless>>

\* The vault was made plain elsewhere: the user confirms on this device
FollowPlain(d) ==
    /\ AskPlain /\ en[d] /\ lock.st = "none" /\ exists /\ files = {0}
    /\ en' = [en EXCEPT ![d] = FALSE] /\ ul' = [ul EXCEPT ![d] = 0]
    /\ UNCHANGED <<exists, files, lock, cp, pw, code, nextKey, faults, choices, garbage, needless>>

\* Converting a plain vault (the existing feature)
Convert(d) ==
    /\ choices < MaxChoices /\ ~en[d] /\ lock.st = "none" /\ Encrypted = {} /\ nextKey <= MaxKey
    /\ exists' = TRUE /\ files' = {nextKey} /\ lock' = OkLock(nextKey)
    /\ en' = [en EXCEPT ![d] = TRUE] /\ ul' = [ul EXCEPT ![d] = nextKey] /\ cp' = [cp EXCEPT ![d] = nextKey]
    /\ pw' = pw \cup {nextKey} /\ code' \in {code, code \cup {nextKey}}
    /\ nextKey' = nextKey + 1 /\ choices' = choices + 1
    /\ UNCHANGED <<faults, garbage, needless>>

\* Stopping the add-on: the vault is decrypted
Stop(d) ==
    /\ StopAction /\ choices < MaxChoices
    /\ en[d] /\ ul[d] # 0 /\ lock = OkLock(ul[d]) /\ files \subseteq {ul[d]}
    /\ files' = (IF files = {} THEN {} ELSE {0}) /\ lock' = NoLock
    /\ en' = [en EXCEPT ![d] = FALSE] /\ ul' = [ul EXCEPT ![d] = 0]
    /\ choices' = choices + 1
    /\ UNCHANGED <<exists, cp, pw, code, nextKey, faults, garbage, needless>>

----------------------------------------------------------------------------

\* The device syncs (or can, at its next cycle)
Syncable(d) ==
    IF en[d]
    THEN ul[d] # 0 /\ (~exists \/ (lock.key = ul[d] /\ lock.st # "none" /\ files \subseteq {ul[d]})
                        \/ (lock.st = "none" /\ files \subseteq {ul[d]}))
    ELSE lock.st = "none" /\ Encrypted = {}

\* Gentle ways out first: the vault is rebuilt only when none of them is open,
\* on this device or another one (a device still unlocked shows the recovery
\* code, one that keeps a copy of the lock puts it back; the dialog says so)
\* (the recovery code is the way for a password the user does not know)
Gentle(d) == Unlock(d) \/ (~ENABLED Unlock(d) /\ RecoverCode(d)) \/ RestoreCopy(d) \/ FollowPlain(d)
Elsewhere(d) == \E e \in Devs \ {d} : ExportCode(e) \/ RestoreCopy(e)
Recover(d) ==
    /\ en[d] /\ ~Syncable(d) /\ ~ENABLED Sync(d)
    /\ \/ Gentle(d)
       \/ Elsewhere(d)
       \/ (~ENABLED Gentle(d) /\ ~ENABLED Elsewhere(d) /\ (RebuildAddon(d) \/ RebuildPlain(d)))

Next ==
    \/ Fault
    \/ \E d \in Devs : Sync(d) \/ Recover(d) \/ Convert(d) \/ Stop(d)

Spec == Init /\ [][Next]_vars /\ \A d \in Devs : WF_vars(Sync(d)) /\ WF_vars(Recover(d))

----------------------------------------------------------------------------
(* Properties *)

\* The vault never holds files of two keys, nor plain files next to a lock
NoMixedVault ==
    /\ Cardinality(files) <= 1
    /\ lock.st # "none" => files \subseteq {lock.key}

\* Encrypted files are never taken for notes
NoGarbage == ~garbage

\* The recovery choices never make the user give up files that could be opened
NoNeedlessLoss == ~needless

\* No dead end: a device that cannot sync always has a way out for the user
NoDeadEnd == \A d \in Devs : ~Syncable(d) => (ENABLED Sync(d) \/ ENABLED Recover(d))

\* Once nothing goes wrong any more, every device syncs again
AllSyncAgain == <>[](\A d \in Devs : Syncable(d))
==========================================================================
