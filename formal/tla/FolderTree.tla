----------------------------- MODULE FolderTree -----------------------------
(***************************************************************************)
(* Folders (empty ones included) created, moved and deleted on several     *)
(* devices, mirrored through Google Drive (src/sync-manager/folder-sync.ts, *)
(* state.ts markFolderRenamed / markFolderDeleted, sync-push.ts folder     *)
(* moves, deletions and creations, sync-scan.ts scanFolders).              *)
(*                                                                         *)
(* Each device keeps the cloud folders it knows (cloud id -> path, the     *)
(* base of a three-way comparison), the places a known folder left         *)
(* (`gone`, removed locally at the end of a pull) and its own changes not  *)
(* pushed yet (folders to create, folder deletions, folder moves new ->    *)
(* old with the cloud id of the moved folder).                             *)
(*                                                                         *)
(* A folder carries a lineage: the user creation it comes from. A move     *)
(* keeps it. Two folders of one lineage are a copy: the bug where a        *)
(* folder moved on one device sat at the old and the new place on another.*)
(*                                                                         *)
(* Paths are flat: a move is a rename. Folders inside a moved folder, and  *)
(* notes, are covered by tests/sim (drive-folder-tree scenarios).          *)
(*                                                                         *)
(* Mode = "current": the code of this model, with the fixes in Fixes (all *)
(*                   of them: the code now; without one: the code before  *)
(*                   that fix, found by this model):                      *)
(*   "left":     a folder moved here from the place a cloud folder just   *)
(*               left (made at its new place, the old one not taken away  *)
(*               yet) moves that cloud folder; was made new (a copy).     *)
(*   "fallback": a move whose folder was deleted in the cloud meanwhile   *)
(*               takes the folder at the old path; was made new, the one  *)
(*               at the old path stayed (a copy).                         *)
(*   "byId":     a folder deleted here is removed in the cloud only when  *)
(*               it is the one known at that path; took the folder there, *)
(*               also one another device had moved there since.           *)
(*   "oneId":    a folder known at a path replaces another known there    *)
(*               (deleted in the cloud, not pulled yet); a move here then *)
(*               took the deleted one and made a new folder (a copy).     *)
(* Mode = "nolist":  pull follows no folder (only notes): code before,     *)
(*                   empty folders did not reach other devices.            *)
(* Mode = "nobase":  two-way mirror without the known folders (rejected    *)
(*                   design): a folder in the cloud and not here is made   *)
(*                   here, a folder here and not in the cloud is pushed.   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Devices, Paths, MaxOps, MaxIds, Mode, Fixes

Fix(f) == Mode = "current" /\ f \in Fixes

None == "none"
Ids == 1..MaxIds
Lins == 0..MaxOps   \* 0: no folder

VARIABLES
    cloud,    \* id -> [st: "unborn" | "alive" | "gone", path, lin]
    nextId,
    local,    \* device -> path -> lineage of the folder there (0: none)
    known,    \* device -> id -> path (None: not known)
    gone,     \* device -> places known folders left, to remove locally
    leftId,   \* device -> such a place -> id of the folder moved away (0: deleted)
    dirty,    \* device -> folders to create (or move to) in the cloud
    dels,     \* device -> folder deletions to push
    moves,    \* device -> new path -> old path (None: no move)
    movedId,  \* device -> new path -> cloud id of the moved folder (0: none)
    ops       \* user operations so far (also the last lineage given)

vars == <<cloud, nextId, local, known, gone, leftId, dirty, dels, moves, movedId, ops>>

Alive(i) == cloud[i].st = "alive"
AliveAt(p) == {i \in Ids : Alive(i) /\ cloud[i].path = p}
CloudPaths == {cloud[i].path : i \in {j \in Ids : Alive(j)}}
CloudPathOf(i) == IF Alive(i) THEN cloud[i].path ELSE None
KnownPaths(d) == {known[d][i] : i \in Ids} \ {None}
LocalPaths(d) == {p \in Paths : local[d][p] # 0}

\* localChangePending: a deletion or a move to / from the path not pushed yet
Pending(d, p) == p \in dels[d] \/ moves[d][p] # None \/ \E n \in Paths : moves[d][n] = p

Init ==
    /\ cloud = [i \in Ids |-> [st |-> "unborn", path |-> None, lin |-> 0, re |-> FALSE]]
    /\ nextId = 1
    /\ local = [d \in Devices |-> [p \in Paths |-> 0]]
    /\ known = [d \in Devices |-> [i \in Ids |-> None]]
    /\ gone = [d \in Devices |-> {}]
    /\ leftId = [d \in Devices |-> [p \in Paths |-> 0]]
    /\ dirty = [d \in Devices |-> {}]
    /\ dels = [d \in Devices |-> {}]
    /\ moves = [d \in Devices |-> [p \in Paths |-> None]]
    /\ movedId = [d \in Devices |-> [p \in Paths |-> 0]]
    /\ ops = 0

-----------------------------------------------------------------------------
(* The user *)

UserCreate(d, p) ==
    /\ ops < MaxOps /\ local[d][p] = 0
    /\ ops' = ops + 1
    /\ local' = [local EXCEPT ![d][p] = ops + 1]
    /\ dirty' = [dirty EXCEPT ![d] = @ \cup {p}]
    /\ UNCHANGED <<cloud, nextId, known, gone, leftId, dels, moves, movedId>>

\* markFolderRenamed: a chained move keeps the cloud source, a move back to the
\* cloud place is no move, a folder never pushed is created at the new place
UserMove(d, o, n) ==
    /\ ops < MaxOps /\ local[d][o] # 0 /\ local[d][n] = 0
    /\ ops' = ops + 1
    /\ local' = [local EXCEPT ![d][n] = local[d][o], ![d][o] = 0]
    /\ LET src == moves[d][o] IN
       IF src # None THEN
            /\ moves' = [moves EXCEPT ![d][o] = None, ![d][n] = IF src = n THEN None ELSE src]
            /\ movedId' = [movedId EXCEPT ![d][o] = 0, ![d][n] = IF src = n THEN 0 ELSE movedId[d][o]]
            /\ dirty' = [dirty EXCEPT ![d] = (@ \ {o}) \cup (IF src = n THEN {} ELSE {n})]
       ELSE IF o \in dirty[d] /\ \A i \in Ids : known[d][i] # o THEN
            /\ dirty' = [dirty EXCEPT ![d] = (@ \ {o}) \cup {n}]
            /\ UNCHANGED <<moves, movedId>>
       ELSE
            /\ moves' = [moves EXCEPT ![d][n] = o]
            /\ movedId' = [movedId EXCEPT ![d][n] =
                    IF \E i \in Ids : known[d][i] = o THEN CHOOSE i \in Ids : known[d][i] = o
                    ELSE IF Fix("left") /\ o \in gone[d] THEN leftId[d][o]
                    ELSE 0]
            /\ dirty' = [dirty EXCEPT ![d] = (@ \ {o}) \cup {n}]
    /\ UNCHANGED <<cloud, nextId, known, gone, leftId, dels>>

\* markFolderDeleted: a folder moved here and not pushed yet deletes the source
UserDelete(d, p) ==
    /\ ops < MaxOps /\ local[d][p] # 0
    /\ ops' = ops + 1
    /\ local' = [local EXCEPT ![d][p] = 0]
    /\ dirty' = [dirty EXCEPT ![d] = @ \ {p}]
    /\ IF moves[d][p] # None
        THEN /\ dels' = [dels EXCEPT ![d] = @ \cup {moves[d][p]}]
             /\ moves' = [moves EXCEPT ![d][p] = None]
             /\ movedId' = [movedId EXCEPT ![d][p] = 0]
        ELSE /\ dels' = [dels EXCEPT ![d] = @ \cup {p}]
             /\ UNCHANGED <<moves, movedId>>
    /\ UNCHANGED <<cloud, nextId, known, gone, leftId>>

\* The known folders k with folder i at p (one cloud folder per path)
Learn(k, i, p) == [j \in Ids |-> IF j = i THEN p ELSE IF Fix("oneId") /\ k[j] = p THEN None ELSE k[j]]

-----------------------------------------------------------------------------
(* A cloud folder found at p (arrive in folder-sync.ts), after this device's *)
(* push: the folder is here already. The place it was known at goes.        *)

KnowAt(d, i, p) ==
    LET before == known[d][i] IN
    /\ known' = [known EXCEPT ![d] = Learn(@, i, p)]
    /\ IF Mode = "current" /\ before # None /\ before # p
        THEN /\ gone' = [gone EXCEPT ![d] = (@ \ {p}) \cup {before}]
             /\ leftId' = [leftId EXCEPT ![d][before] = i]
        ELSE /\ gone' = [gone EXCEPT ![d] = @ \ {p}]
             /\ UNCHANGED leftId

\* A new cloud folder at p for the folder here (ensureFoldersExist). re: made
\* anew by a move whose folder was deleted in the cloud meanwhile
NewFolder(d, p, re) ==
    /\ nextId <= MaxIds
    /\ cloud' = [cloud EXCEPT ![nextId] = [st |-> "alive", path |-> p, lin |-> local[d][p], re |-> re]]
    /\ nextId' = nextId + 1
    /\ known' = [known EXCEPT ![d] = Learn(@, nextId, p)]
    /\ gone' = [gone EXCEPT ![d] = @ \ {p}]
    /\ UNCHANGED leftId

NewAt(d, p) == NewFolder(d, p, FALSE)

\* ensureFoldersExist: the folder there is used, or a new one made
EnsureAt(d, p) ==
    IF AliveAt(p) # {}
        THEN LET j == CHOOSE j \in AliveAt(p) : TRUE IN
             /\ KnowAt(d, j, p)
             /\ local' = [local EXCEPT ![d][p] = cloud[j].lin]
             /\ UNCHANGED <<cloud, nextId>>
        ELSE /\ NewAt(d, p)
             /\ UNCHANGED local

(* The push: folder moves first, then deletions, then creations *)

PushMove(d, n) ==
    /\ moves[d][n] # None
    /\ dirty' = [dirty EXCEPT ![d] = @ \ {n}]
    /\ moves' = [moves EXCEPT ![d][n] = None]
    /\ movedId' = [movedId EXCEPT ![d][n] = 0]
    /\ IF local[d][n] = 0 THEN UNCHANGED <<cloud, nextId, local, known, gone, leftId>>
       ELSE IF AliveAt(n) # {} THEN EnsureAt(d, n)       \* folderToMove: a folder there already
       ELSE LET o == moves[d][n]
                \* by id; a folder deleted in the cloud meanwhile: the one at the old path
                src == IF movedId[d][n] # 0 /\ Alive(movedId[d][n]) THEN {movedId[d][n]}
                       ELSE IF movedId[d][n] # 0 /\ ~Fix("fallback") THEN {}
                       ELSE AliveAt(o) IN
            IF src # {}
                THEN LET i == CHOOSE i \in src : TRUE IN
                     /\ cloud' = [cloud EXCEPT ![i].path = n]
                     /\ KnowAt(d, i, n)
                     /\ UNCHANGED <<nextId, local>>
                ELSE /\ NewFolder(d, n, TRUE)
                     /\ UNCHANGED local
    /\ UNCHANGED <<dels, ops>>

NoMovesLeft(d) == \A p \in Paths : moves[d][p] = None

\* A folder there again is not deleted; otherwise the folder at that path goes,
\* if it is the one known there (another device may have moved or made another
\* folder there since)
Doomed(d, p) == IF Fix("byId") THEN {i \in AliveAt(p) : known[d][i] = p} ELSE AliveAt(p)

PushDelete(d, p) ==
    /\ NoMovesLeft(d) /\ p \in dels[d]
    /\ dels' = [dels EXCEPT ![d] = @ \ {p}]
    /\ IF local[d][p] # 0 THEN UNCHANGED <<cloud, known>>
       ELSE /\ cloud' = [i \in Ids |-> IF i \in Doomed(d, p) THEN [cloud[i] EXCEPT !.st = "gone"] ELSE cloud[i]]
            /\ known' = [known EXCEPT ![d] = [i \in Ids |-> IF i \in Doomed(d, p) THEN None ELSE @[i]]]
    /\ UNCHANGED <<nextId, local, gone, leftId, dirty, moves, movedId, ops>>

PushCreate(d, p) ==
    /\ NoMovesLeft(d) /\ dels[d] = {} /\ p \in dirty[d]
    /\ dirty' = [dirty EXCEPT ![d] = @ \ {p}]
    /\ IF local[d][p] = 0 THEN UNCHANGED <<cloud, nextId, local, known, gone, leftId>>
       ELSE EnsureAt(d, p)
    /\ UNCHANGED <<dels, moves, movedId, ops>>

-----------------------------------------------------------------------------
(* The pull, one cloud folder at a time (change feed or folder listing).    *)

PullFolder(d, i) ==
    LET c == CloudPathOf(i)
        k == known[d][i] IN
    /\ c # k
    /\ known' = [known EXCEPT ![d] = IF c = None THEN [@ EXCEPT ![i] = None] ELSE Learn(@, i, c)]
    /\ CASE Mode = "current" ->
            \* leave / arrive: the place here is made unless a local change waits
            \* (a folder there already is that cloud folder from now on, unless it
            \* is one made here and not pushed yet)
            /\ local' = IF c # None /\ ~Pending(d, c) /\ (local[d][c] = 0 \/ c \notin dirty[d])
                            THEN [local EXCEPT ![d][c] = cloud[i].lin] ELSE local
            /\ gone' = [gone EXCEPT ![d] = (IF c # None THEN @ \ {c} ELSE @) \cup (IF k # None THEN {k} ELSE {})]
            /\ leftId' = IF k # None THEN [leftId EXCEPT ![d][k] = IF c # None THEN i ELSE 0] ELSE leftId
            /\ dirty' = IF k # None THEN [dirty EXCEPT ![d] = @ \ {k}] ELSE dirty
         [] Mode = "nobase" ->
            /\ local' = IF c # None /\ ~Pending(d, c) /\ c \notin dirty[d] /\ local[d][c] = 0
                            THEN [local EXCEPT ![d][c] = cloud[i].lin] ELSE local
            /\ UNCHANGED <<gone, leftId, dirty>>
         [] Mode = "nolist" ->
            UNCHANGED <<local, gone, leftId, dirty>>
    /\ UNCHANGED <<cloud, nextId, dels, moves, movedId, ops>>

\* removeFoldersGoneFromCloud (end of the pull): a place the cloud still has is
\* kept, one with a local change waits, the others are removed here
SweepGone(d, p) ==
    /\ p \in gone[d]
    /\ IF p \in KnownPaths(d)
        THEN /\ gone' = [gone EXCEPT ![d] = @ \ {p}]
             /\ UNCHANGED local
        ELSE /\ ~Pending(d, p) /\ p \notin dirty[d]
             /\ gone' = [gone EXCEPT ![d] = @ \ {p}]
             /\ local' = [local EXCEPT ![d][p] = 0]
    /\ UNCHANGED <<cloud, nextId, known, leftId, dirty, dels, moves, movedId, ops>>

(* Full vault scan (scanFolders): finds what the folder events missed       *)

ScanAdded(d) ==
    IF Mode = "nobase"
        THEN {p \in LocalPaths(d) : p \notin CloudPaths /\ ~Pending(d, p) /\ p \notin dirty[d]}
        ELSE {p \in LocalPaths(d) : p \notin KnownPaths(d) /\ p \notin gone[d] /\ ~Pending(d, p) /\ p \notin dirty[d]}
ScanMissing(d) ==
    IF Mode = "nobase" THEN {}
    ELSE {k \in KnownPaths(d) : local[d][k] = 0 /\ ~Pending(d, k) /\ k \notin dirty[d] /\ k \notin gone[d]}

Scan(d) ==
    /\ ScanAdded(d) \cup ScanMissing(d) # {}
    /\ dirty' = [dirty EXCEPT ![d] = @ \cup ScanAdded(d)]
    /\ dels' = [dels EXCEPT ![d] = @ \cup ScanMissing(d)]
    /\ UNCHANGED <<cloud, nextId, local, known, gone, leftId, moves, movedId, ops>>

-----------------------------------------------------------------------------

Next ==
    \E d \in Devices :
        \/ \E p \in Paths : UserCreate(d, p) \/ UserDelete(d, p)
        \/ \E o, n \in Paths : o # n /\ UserMove(d, o, n)
        \/ \E p \in Paths : PushMove(d, p) \/ PushDelete(d, p) \/ PushCreate(d, p) \/ SweepGone(d, p)
        \/ \E i \in Ids : PullFolder(d, i)
        \/ Scan(d)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Properties *)

TypeOK ==
    /\ nextId \in 1..(MaxIds + 1)
    /\ \A d \in Devices : \A p \in Paths : local[d][p] \in Lins

\* Nothing left to push, every cloud change pulled, nothing found by a scan
Quiet ==
    \A d \in Devices :
        /\ dirty[d] = {} /\ dels[d] = {} /\ NoMovesLeft(d) /\ gone[d] = {}
        /\ \A i \in Ids : known[d][i] = CloudPathOf(i)
        /\ ScanAdded(d) \cup ScanMissing(d) = {}

\* One folder of a name in the cloud (Drive allows two)
NoDuplicate == \A p \in Paths : Cardinality(AliveAt(p)) <= 1

\* A folder is never in the cloud twice (moved, not copied). A folder deleted in
\* the cloud and moved meanwhile on two devices comes back on each (the moves win
\* over the deletion): no folder of the cloud was copied.
NoCopyInCloud ==
    \A i, j \in Ids : (i # j /\ Alive(i) /\ Alive(j) /\ cloud[i].lin = cloud[j].lin) => cloud[i].re /\ cloud[j].re

\* Synced, every device holds the folders of the cloud, empty ones included
Converged == Quiet => \A d \in Devices : LocalPaths(d) = CloudPaths

=============================================================================
