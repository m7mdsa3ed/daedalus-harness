/* The thread-tag vocabulary — the list of flags a thread can carry
   (docs/thread-tags.md). Builtins the server ships beside the person's own,
   global and ordered, the model-roles shape. A write invalidates the key
   rather than patching the cache, so the Settings page, the tag picker and
   every row chip see the change together. */
import { api, type ServerSettings, type ThreadTag } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { threadTagsKey } from "./keys"
import { useApiMutation } from "./helpers"

/** Add a custom tag. `id` is optional: the server mints one when unnamed. */
export function useCreateThreadTag() {
  const settings = useServer()
  return useApiMutation<
    { id?: string; title: string; description?: string; icon?: string; sortOrder?: number },
    ThreadTag
  >([threadTagsKey(settings)], (s: ServerSettings, input) =>
    api(s, "/api/thread-tags", { method: "POST", body: JSON.stringify(input) }),
  )
}

/** Update a tag's title/description/icon/order. `id` is stable — assignments
    point at it, and a builtin's id is what the derivation reads. */
export function useUpdateThreadTag() {
  const settings = useServer()
  return useApiMutation<
    { id: string; title?: string; description?: string; icon?: string; sortOrder?: number },
    ThreadTag
  >([threadTagsKey(settings)], (s: ServerSettings, input) =>
    api(s, `/api/thread-tags/${input.id}`, { method: "PUT", body: JSON.stringify(input) }),
  )
}

/** Delete a custom tag (the server refuses a builtin). Assignments naming
    it are left dangling on purpose — readers ignore an id no row answers. */
export function useDeleteThreadTag() {
  const settings = useServer()
  return useApiMutation<{ id: string }, { ok: boolean }>(
    [threadTagsKey(settings)],
    (s: ServerSettings, input) => api(s, `/api/thread-tags/${input.id}`, { method: "DELETE" }),
  )
}
