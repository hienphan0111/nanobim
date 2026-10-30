import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import {
  MEMBER_ROLES,
  ProjectMembersController,
  type ProjectMembersApi,
  type ProjectMembersState,
} from "./project-members-controller.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";

const FORM_LABELS = {
  add: m.memberAdd,
  update: m.memberChangeRoles,
  remove: m.memberRemove,
};

export interface ProjectMembersSectionProps {
  api: ProjectMembersApi;
  projectId: string;
  selfUserId: string | null;
  canSubmit: () => boolean;
  /** Project archived or offline: every control is disabled. */
  disabled: boolean;
  onProjectArchived?: () => void;
}

/** Members of one project. The controller lives and dies with `projectId` and this section. */
export function ProjectMembersSection(props: ProjectMembersSectionProps) {
  const { api, projectId, selfUserId, canSubmit, disabled } = props;
  const onArchived = useRef(props.onProjectArchived);
  onArchived.current = props.onProjectArchived;
  const [session, setSession] = useState<{ controller: ProjectMembersController; projectId: string } | null>(null);
  useEffect(() => {
    const controller = new ProjectMembersController(api, projectId, {
      selfUserId,
      canSubmit,
      onProjectArchived: () => onArchived.current?.(),
    });
    setSession({ controller, projectId });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, selfUserId, canSubmit]);
  useEffect(() => {
    session?.controller.refreshAvailability();
  }, [session, disabled]);
  if (session === null || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <MembersContent controller={session.controller} disabled={disabled} />;
}

function MembersContent({ controller, disabled }: { controller: ProjectMembersController; disabled: boolean }) {
  const state: ProjectMembersState = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const { form, fieldErrors } = state;
  const locked = disabled || state.submitting;
  const errId = (f: string) => `${id}-err-${f}`;
  const describe = (f: string) => ({
    "aria-invalid": fieldErrors[f] !== undefined,
    "aria-describedby": fieldErrors[f] !== undefined ? errId(f) : undefined,
  });
  const error = (f: string) => fieldErrors[f] !== undefined && <p id={errId(f)}>{fieldErrors[f]}</p>;
  return (
    <section aria-labelledby={`${id}-title`}>
      <h4 id={`${id}-title`}>{m.membersTitle}</h4>
      <div role="status" aria-live="polite">{state.message ?? ""}</div>
      {state.status === "loading" && <p>{desktopMessages.loading}</p>}
      {state.status === "error" && (
        <button type="button" disabled={disabled} onClick={() => void controller.reload()}>{m.memberRetry}</button>
      )}
      {state.rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>{m.memberColUser}</th>
              <th>{m.memberColRoles}</th>
              <th>{m.memberColStatus}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {state.rows.map((row) => (
              <tr key={row.userId}>
                <td>{row.isSelf ? `${row.userId} ${m.memberSelf}` : row.userId}</td>
                <td>{row.roleLabels.join(", ")}</td>
                <td>{row.statusLabel}</td>
                <td>
                  {row.actions.includes("update") && (
                    <button type="button" disabled={locked} onClick={() => controller.openUpdate(row.userId)}>{m.memberChangeRoles}</button>
                  )}
                  {row.actions.includes("remove") && (
                    <button type="button" disabled={locked} onClick={() => controller.openRemove(row.userId)}>{m.memberRemove}</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {state.canLoadMore && (
        <button type="button" disabled={disabled} onClick={() => void controller.loadMore()}>{m.memberLoadMore}</button>
      )}
      {state.loadingMore && <p>{desktopMessages.loading}</p>}
      {form === null && (
        <button type="button" disabled={locked} onClick={() => controller.openAdd()}>{m.memberAdd}</button>
      )}
      {form !== null && (
        <form
          aria-label={FORM_LABELS[form.kind]}
          onSubmit={(e) => {
            e.preventDefault();
            void controller.submit();
          }}
        >
          {form.kind === "add" ? (
            <>
              <label>
                {m.memberFieldUserId}
                <input
                  type="text"
                  disabled={locked}
                  value={form.userId}
                  onChange={(e) => controller.setUserId(e.target.value)}
                  {...describe("userId")}
                />
              </label>
              {error("userId")}
            </>
          ) : (
            <p>{form.userId}</p>
          )}
          {form.kind !== "remove" && (
            <fieldset aria-describedby={fieldErrors.roles !== undefined ? errId("roles") : undefined}>
              <legend>{m.memberFieldRoles}</legend>
              {MEMBER_ROLES.map((role) => (
                <label key={role}>
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={form.roles.includes(role)}
                    onChange={(e) => controller.toggleRole(role, e.target.checked)}
                  />
                  {m.memberRoles[role]}
                </label>
              ))}
              {error("roles")}
            </fieldset>
          )}
          {form.kind === "remove" && (
            <>
              <label>
                {m.memberFieldHandover}
                <select
                  disabled={locked}
                  value={form.handoverUserId}
                  onChange={(e) => controller.setHandoverUserId(e.target.value)}
                  {...describe("handoverUserId")}
                >
                  <option value="">{m.memberNoHandover}</option>
                  {state.handoverCandidates.map((u) => (
                    <option key={u} value={u}>{u}</option>
                  ))}
                </select>
              </label>
              {error("handoverUserId")}
            </>
          )}
          <label>
            {m.memberFieldReason}
            <textarea
              required
              disabled={locked}
              value={form.reason}
              onChange={(e) => controller.setReason(e.target.value)}
              {...describe("reason")}
            />
          </label>
          {error("reason")}
          <button type="submit" disabled={disabled || !state.canSubmit}>{state.submitting ? m.memberSending : m.memberSubmit}</button>
          <button type="button" disabled={locked} onClick={() => controller.closeForm()}>{m.memberCancel}</button>
        </form>
      )}
    </section>
  );
}
