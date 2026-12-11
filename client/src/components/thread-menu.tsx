/* ── A thread's actions ── one vocabulary, two surfaces.

   The sidebar row (the ⋯ menu, and the right-click — or long-press, on a
   phone — context menu) is where a thread's own actions live — rename, pin,
   open in a new tab, copy its link, delete — and it is the surface that has
   *every* thread, not just the routed one. The header's ⋯ now offers the same
   list behind one row,
   because the sidebar is not always there to be asked: it is collapsed on a
   narrow screen, and the thread the reader means is the one already on screen.

   So the header menu is three rows deep by design. "Open a panel" is a
   submenu of the workspace group, and everything about the routed thread —
   the sidebar's five, plus what only this surface can say (Refresh, the
   Connection submenu, its id, the project it runs in) — is behind "This
   thread". Both lists are still built here, next to the row's, so the two
   surfaces cannot drift apart. */
import * as React from "react"
import {
  Activity,
  Archive,
  Bell,
  BellOff,
  Check,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  GitBranchIcon,
  EyeOff,
  Link as LinkIcon,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  PinOff,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Square,
  SquareTerminal,
  Tag,
  Trash2,
  Undo2,
} from "lucide-react"
import { tagIcon, useThreadTags } from "@/lib/thread-tags"
import { useNavigate } from "react-router"

import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelGroup, PanelItem, PanelSeparator, PanelSub, PanelSubContent, PanelSubTrigger, PanelTrigger } from "@/components/ui/panel"
import { renderMenuItems, type MenuItemSpec } from "@/components/item-context-menu"
import { openInItems } from "@/components/open-in-menu"
import { MENU_ROW, MENU_WIDTH, MenuRow } from "@/components/menu-row"
import { ChangelogDialog } from "@/components/changelog-dialog"
import { useAppMeta } from "@/lib/queries"
import { releaseUnseen, useSeenRelease } from "@/lib/whats-new"
import { useConfirm } from "@/components/confirm-dialog"
import { usePrompt } from "@/components/prompt-dialog"
import { useNewTag } from "@/components/new-tag-dialog"
import type { Actions } from "@/lib/actions"
import { describeError, reportError } from "@/lib/errors"
import { usePins } from "@/lib/pins"
import { projectPath, settingsFormPath, threadPath } from "@/lib/router"
import { ApiError, threadNotifies, type HelperCommand, type Project, type SessionMeta } from "@/lib/settings"
import { useProjects } from "@/lib/queries/catalog"
import { useCreateThreadTag } from "@/lib/queries/thread-tags"
import { useServer } from "@/lib/server-context"
import { useStoreSelect } from "@/lib/store"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"

/** Copy the address of a thread. The one action that is the same sentence on
    every surface, so it is written once. */
function copyThreadLink(session: SessionMeta) {
  writeClipboard(new URL(threadPath(session.id), window.location.origin).toString())
    .then(() => toast.success("Link copied"))
    .catch((err) => reportError(err, "Couldn't copy the link"))
}

/** What the server caps a hand-typed title at (`TITLE_MAX` in sessions.ts) —
    stated here so the box stops where the server would trim, rather than
    accepting text it silently loses. */
const TITLE_MAX = 200

const pinItem = (
  session: SessionMeta,
  pinned: boolean,
  pin: (session: SessionMeta) => void
): MenuItemSpec => ({
  label: pinned ? "Unpin" : "Pin to top",
  icon: pinned ? <PinOff /> : <Pin />,
  onClick: () => pin(session),
})

const hideItem = (
  session: SessionMeta,
  hide: (session: SessionMeta) => void
): MenuItemSpec => ({
  label: session.hiddenAt ? "Unhide" : "Hide",
  icon: session.hiddenAt ? <Eye /> : <EyeOff />,
  onClick: () => hide(session),
})

const closeItem = (
  session: SessionMeta,
  close: (session: SessionMeta) => void
): MenuItemSpec => ({
  label: session.closedAt ? "Reopen" : "Close",
  icon: session.closedAt ? <Play /> : <Archive />,
  hint: session.closedAt
    ? "Run it again when you send"
    : "Stop it and take it out of the open lists",
  onClick: () => close(session),
})

/** The derived builtins follow their timestamps — toggling one here would
    store a flag the next restore strands. They are drawn by their own
    actions (Trash, Hide, Close), never as checkboxes. */
const DERIVED_TAGS = new Set(["deleted", "hidden", "closed"])

/** The Tags submenu: every stored tag with its check, toggling one sends the
    whole set in one PATCH (the server refuses an unknown id). Built from
    the loaded vocabulary; under a server without thread tags there is
    nothing to offer, and the submenu is omitted rather than drawn empty.
    "New tag…" closes it: make a custom tag and put it on this thread in one
    go, without a trip to Settings › Thread tags. */
const tagsSubmenu = (
  session: SessionMeta,
  tags: readonly { id: string; title: string; description: string; icon: string }[],
  setTags: (session: SessionMeta, tagIds: string[]) => void,
  newTag?: (session: SessionMeta) => void
): MenuItemSpec | null => {
  const offered = tags.filter((t) => !DERIVED_TAGS.has(t.id))
  if (offered.length === 0) return null
  const current = new Set(session.tagIds ?? [])
  return {
    type: "sub",
    label: "Tags",
    icon: <Tag />,
    hint: current.size ? `${current.size} on` : undefined,
    items: [
      ...offered.map((tag): MenuItemSpec => {
        const Icon = tagIcon(tag.icon)
        const on = current.has(tag.id)
        return {
          label: tag.title,
          icon: <Icon />,
          hint: tag.description || undefined,
          trailing: on ? <Check aria-hidden className="size-4" /> : undefined,
          onClick: () => {
            const next = new Set(current)
            if (on) next.delete(tag.id)
            else next.add(tag.id)
            setTags(session, [...next])
          },
        }
      }),
      ...(newTag
        ? ([
            { type: "separator" },
            { label: "New tag…", icon: <Plus />, onClick: () => newTag(session) },
          ] satisfies MenuItemSpec[])
        : []),
    ],
  }
}

/** Muting reads the effective state: a hidden thread is muted until someone
    says otherwise, so its row offers "Unmute". */
const notifyItem = (
  session: SessionMeta,
  toggle: (session: SessionMeta) => void
): MenuItemSpec => ({
  label: threadNotifies(session) ? "Mute notifications" : "Unmute notifications",
  icon: threadNotifies(session) ? <BellOff /> : <Bell />,
  onClick: () => toggle(session),
})

const renameItem = (session: SessionMeta, rename: (session: SessionMeta) => void): MenuItemSpec => ({
  label: "Rename",
  icon: <Pencil />,
  onClick: () => rename(session),
})

const deleteItem = (
  session: SessionMeta,
  onDelete: (session: SessionMeta) => void
): MenuItemSpec => ({
  label: "Delete",
  icon: <Trash2 />,
  destructive: true,
  onClick: () => onDelete(session),
})

/** "Remove worktree", for an isolated thread whose checkout is still there.
    Archiving leaves it on purpose — the work is in it — so this is the
    deliberate second step, on both the live and the Trash menu. */
const worktreeItems = (
  session: SessionMeta,
  onRemove?: (session: SessionMeta) => void
): MenuItemSpec[] =>
  onRemove && session.worktree && session.worktree.exists !== false
    ? [{ label: "Remove worktree", icon: <GitBranchIcon />, onClick: () => onRemove(session) }]
    : []

/** The row menu for a live thread — Trash rows get their own two items.
    `beside` is false on a phone, where "Open to the side" would be undone by
    the fold before the column was read. */
export function threadMenuItems(
  session: SessionMeta,
  pinned: boolean,
  handlers: {
    onRename: (session: SessionMeta) => void
    onDelete: (session: SessionMeta) => void
    onPin: (session: SessionMeta) => void
    onHide: (session: SessionMeta) => void
    onClose?: (session: SessionMeta) => void
    onToggleNotify: (session: SessionMeta) => void
    onSetTags?: (session: SessionMeta, tagIds: string[]) => void
    onNewTag?: (session: SessionMeta) => void
    onRemoveWorktree?: (session: SessionMeta) => void
  },
  options: { beside?: boolean; tags?: readonly { id: string; title: string; description: string; icon: string }[] } = {}
): MenuItemSpec[] {
  /* ── Open comes first ──
     Clicking the row navigates the tab in front, which is what a tab is for;
     the two rows above the separator are the *other* two shapes it can take
     (`openInItems` — one vocabulary shared with every other place-shaped row in
     the chrome, and the same one a drag into the dock performs). They are not a
     second name for the click: one adds a tab and the other splits the dock. */
  return [
    ...openInItems(threadPath(session.id), options),
    { type: "separator" },
    renameItem(session, handlers.onRename),
    pinItem(session, pinned, handlers.onPin),
    hideItem(session, handlers.onHide),
    ...(handlers.onClose ? [closeItem(session, handlers.onClose)] : []),
    ...(handlers.onSetTags && options.tags
      ? [tagsSubmenu(session, options.tags, handlers.onSetTags, handlers.onNewTag)].filter((i): i is MenuItemSpec => i !== null)
      : []),
    notifyItem(session, handlers.onToggleNotify),
    { label: "Copy link", icon: <LinkIcon />, onClick: () => copyThreadLink(session) },
    { type: "separator" },
    ...worktreeItems(session, handlers.onRemoveWorktree),
    deleteItem(session, handlers.onDelete),
  ]
}

export function trashMenuItems(
  session: SessionMeta,
  restore: (session: SessionMeta) => void,
  purge: (session: SessionMeta) => void,
  removeWorktree?: (session: SessionMeta) => void
): MenuItemSpec[] {
  return [
    { label: "Restore", icon: <Undo2 />, onClick: () => restore(session) },
    ...worktreeItems(session, removeWorktree),
    { type: "separator" },
    {
      label: "Delete forever",
      icon: <Trash2 />,
      destructive: true,
      onClick: () => purge(session),
    },
  ]
}

/**
 * Delete / restore / purge, with the confirmations and the Undo toast.
 *
 * Shared by the sidebar list and the header menu: deleting a thread stops an
 * agent and can kill a running turn, so the sentence that asks about it must
 * be the same one wherever it is asked — and the toast's one-click way back
 * has to exist on both.
 */
export function useThreadRowActions(
  actions: Actions,
  opts: { activeThreadId?: string | null; onLeave?: () => void } = {}
) {
  const confirm = useConfirm()
  const prompt = usePrompt()
  const askNewTag = useNewTag()
  const createTag = useCreateThreadTag()
  const { activeThreadId } = opts
  /* Held in a ref, not closed over: the sidebar hands over an inline arrow and
     its rows are memoized on these handlers — a fresh identity per render
     would re-render every row on every streamed token. */
  const leave = React.useRef(opts.onLeave)
  leave.current = opts.onLeave

  const remove = React.useCallback(
    async (session: SessionMeta) => {
      /* A draft was never started: no process to stop, no server row, and
         nothing for Trash to hold. Discarding it is the whole operation. */
      if (session.draft) {
        if (
          !(await confirm({
            title: "Discard this thread?",
            description:
              "It was never started, so there is no agent to stop and nothing to restore afterwards.",
            confirmLabel: "Discard",
            destructive: true,
          }))
        )
          return
        if (activeThreadId === session.id) leave.current?.()
        void actions.deleteThread(session.id)
        return
      }
      if (
        !(await confirm({
          title: `Delete "${session.title}"?`,
          description:
            "The agent process is stopped and the thread moves to Trash, where it can be restored.",
          confirmLabel: "Delete",
          destructive: true,
        }))
      )
        return
      // Leave the route first: a deleted thread has no page to show.
      if (activeThreadId === session.id) leave.current?.()
      actions
        .deleteThread(session.id)
        .then(() =>
          toast("Moved to Trash", {
            description: session.title,
            action: {
              label: "Undo",
              onClick: () => {
                actions
                  .restoreThread(session.id)
                  .catch((err) => reportError(err, "Couldn't restore the thread"))
              },
            },
          })
        )
        .catch((err) => reportError(err, "Couldn't delete the thread"))
    },
    [confirm, activeThreadId, actions]
  )

  /* Asking for the name and saving it are one action, so they are one
     callback: every surface that offers Rename offers the same dialog, the
     same trim and the same failure. A draft is renamed too — its name is
     carried into the create call by the first message. */
  const rename = React.useCallback(
    async (session: SessionMeta) => {
      const title = await prompt({
        title: "Rename thread",
        value: session.title,
        placeholder: "Thread name",
        confirmLabel: "Rename",
        maxLength: TITLE_MAX,
      })
      if (title === null || title === session.title) return
      actions
        .renameThread(session.id, title)
        .catch((err) => reportError(err, "Couldn't rename the thread"))
    },
    [actions, prompt]
  )

  const pin = React.useCallback(
    (session: SessionMeta) => {
      actions.togglePin(session.id).catch((err) => reportError(err, "Couldn't pin the thread"))
    },
    [actions]
  )

  const hide = React.useCallback(
    (session: SessionMeta) => {
      actions
        .toggleHidden(session.id)
        .catch((err) => reportError(err, session.hiddenAt ? "Couldn't unhide the thread" : "Couldn't hide the thread"))
    },
    [actions]
  )

  const close = React.useCallback(
    (session: SessionMeta) => {
      actions
        .toggleClosed(session.id)
        .catch((err) => reportError(err, session.closedAt ? "Couldn't reopen the thread" : "Couldn't close the thread"))
    },
    [actions]
  )

  const setTags = React.useCallback(
    (session: SessionMeta, tagIds: string[]) => {
      actions
        .setThreadTags(session.id, tagIds)
        .catch((err) => reportError(err, "Couldn't update the thread's tags"))
    },
    [actions]
  )

  /* Naming the tag, creating it and putting it on the thread are one action.
     The dialog asks for a title and an icon; the id is minted by the server
     and the description is Settings › Thread tags' to add. The thread's set
     is sent whole, like a toggle; the server drops the derived ids it carries. */
  const newTag = React.useCallback(
    async (session: SessionMeta) => {
      const answer = await askNewTag({ description: `Create a tag and add it to "${session.title}".` })
      if (!answer) return
      try {
        const tag = await createTag.mutateAsync({ title: answer.title, description: "", icon: answer.icon })
        await actions.setThreadTags(session.id, [...(session.tagIds ?? []), tag.id])
      } catch (err) {
        reportError(err, "Couldn't add the tag")
      }
    },
    [actions, askNewTag, createTag.mutateAsync]
  )

  const toggleNotify = React.useCallback(
    (session: SessionMeta) => {
      actions
        .toggleNotify(session.id)
        .catch((err) =>
          reportError(err, threadNotifies(session) ? "Couldn't mute the thread" : "Couldn't unmute the thread")
        )
    },
    [actions]
  )

  const restore = React.useCallback(
    (session: SessionMeta) => {
      actions
        .restoreThread(session.id)
        .catch((err) => reportError(err, "Couldn't restore the thread"))
    },
    [actions]
  )

  const purge = React.useCallback(
    async (session: SessionMeta) => {
      if (
        !(await confirm({
          title: `Delete "${session.title}" forever?`,
          description:
            "The harness forgets this thread. Only the agent's own transcript file would still have the conversation.",
          confirmLabel: "Delete forever",
          destructive: true,
        }))
      )
        return
      actions
        .purgeThread(session.id)
        .catch((err) => reportError(err, "Couldn't delete the thread"))
    },
    [confirm, actions]
  )

  /* Asked once plainly; when the server refuses because of uncommitted work,
     its refusal — which names the files — is the second question. */
  const removeWorktree = React.useCallback(
    async (session: SessionMeta) => {
      const branch = session.worktree?.branch ?? "its branch"
      if (
        !(await confirm({
          title: "Remove this thread's worktree?",
          description: `The checkout under ${session.worktree?.path ?? ".daedalus/worktrees"} is deleted; the branch ${branch} and its commits are kept. The thread cannot run again without it.`,
          confirmLabel: "Remove",
          destructive: true,
        }))
      )
        return
      try {
        await actions.removeWorktree(session.id)
        toast.success("Worktree removed", { description: `Branch ${branch} is kept.` })
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) {
          reportError(err, "Couldn't remove the worktree")
          return
        }
        if (
          !(await confirm({
            title: "Remove it anyway?",
            description: describeError(err).title,
            confirmLabel: "Remove anyway",
            destructive: true,
          }))
        )
          return
        actions
          .removeWorktree(session.id, true)
          .then(() => toast.success("Worktree removed", { description: `Branch ${branch} is kept.` }))
          .catch((again) => reportError(again, "Couldn't remove the worktree"))
      }
    },
    [confirm, actions]
  )

  return { rename, remove, restore, purge, pin, hide, close, setTags, newTag, toggleNotify, removeWorktree }
}

import { writeClipboard } from "@/lib/clipboard"
