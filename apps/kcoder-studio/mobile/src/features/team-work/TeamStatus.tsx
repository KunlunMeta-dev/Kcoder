import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { Button } from "@/components/ui";
import { t } from "@/i18n";
import type { TaskRuntime } from "@/runtime/task-runtime";
import { captureTaskOwner } from "@/runtime/task-runtime/task-owner";
import {
  readTeamProjects,
  readTeamArtifact,
  supportsTeamArtifact,
  supportsTeamRead,
  type ProjectSummary,
} from "@/runtime/task-runtime/team-projects";
import { useTaskAppearance } from "../task/taskStyles";
import {
  checkTeamReview,
  inspectTeamReview,
  submitTeamReview,
} from "@/runtime/task-runtime/team-review";
import type { ReviewRef } from "@/runtime/task-runtime/team-projects";

const states = {
  draft: "task.team_draft",
  running: "task.team_running",
  paused: "task.team_paused",
  stopped: "task.team_stopped",
  waiting_review: "task.team_review",
  completed: "task.team_completed",
  failed: "task.team_failed",
  needs_reconciliation: "task.team_unconfirmed",
} as const;

function ReportPreview({
  task,
  item,
  current,
}: {
  task: TaskRuntime;
  item: ProjectSummary;
  current: () => boolean;
}) {
  const { styles } = useTaskAppearance();
  const [selected, setSelected] = useState<number>();
  const [report, setReport] = useState<Awaited<ReturnType<typeof readTeamArtifact>>>();
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  useEffect(() => () => { ++version.current; }, []);
  if (!current() || !supportsTeamArtifact(task)) return null;
  const choose = async (index: number) => {
    const next = ++version.current;
    const row = item.artifacts?.[index];
    setReport(undefined);
    setFailed(false);
    if (index === selected || !row) {
      setSelected(undefined);
      return;
    }
    setSelected(index);
    const valid = () => version.current === next && current();
    try {
      const result = await readTeamArtifact(task, row.address, valid);
      if (valid()) setReport(result);
    } catch {
      if (valid()) setFailed(true);
    }
  };
  return (
    <View style={styles.taskMenuEditor}>
      {item.artifacts?.map((row, index) => (
        <View key={row.address.attemptId}>
          <Button
            testID={"team-preview-" + row.address.attemptId}
            onPress={() => choose(index)}
          >
            {selected === index ? t("common.close") : t("task.team_preview", { p0: row.title })}
          </Button>
          {selected === index && (
            failed ? (
              <Text accessibilityLiveRegion="polite" style={styles.taskMenuDetail}>
                {t("task.team_preview_failed")}
              </Text>
            ) : report ? (
              <View>
                <Text style={styles.taskMenuDetail}>
                  {row.title} · {t(
                    report.integrity === "legacy" ? "task.team_preview_legacy"
                      : report.review === "approved" ? "task.team_preview_approved"
                      : report.review === "rejected" ? "task.team_preview_rejected"
                      : "task.team_preview_unreviewed"
                  )}
                </Text>
                <Text selectable style={styles.taskMenuText}>{report.text}</Text>
              </View>
            ) : <ActivityIndicator />
          )}
        </View>
      ))}
    </View>
  );
}

function ReviewPanel({
  task,
  review,
  waiting,
  refresh,
  current,
}: {
  task: TaskRuntime;
  review: ReviewRef;
  waiting: boolean;
  refresh: () => void;
  current: () => boolean;
}) {
  const { styles } = useTaskAppearance();
  const [form, setForm] = useState<Awaited<ReturnType<typeof inspectTeamReview>>>();
  const [decision, setDecision] = useState<"approve" | "reject">();
  const [note, setNote] = useState<"pending" | "error" | "none">();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const valid = () => alive.current && current();
  const run = async (confirm = false) => {
    if (locked.current || !valid()) return;
    locked.current = true;
    setBusy(true);
    setNote(undefined);
    try {
      if (confirm && decision && form) {
        await submitTeamReview(form, decision);
        if (valid()) refresh();
        return;
      }
      const status = await checkTeamReview(task, review, valid);
      if (!valid()) return;
      if (status === "confirmed") {
        refresh();
        return;
      }
      if (status === "pending") {
        setNote("pending");
        return;
      }
      if (!waiting) {
        setNote("none");
        return;
      }
      const data = await inspectTeamReview(task, review, valid);
      if (valid()) setForm(data);
    } catch {
      if (valid()) {
        setDecision(undefined);
        setForm(undefined);
        setNote("error");
      }
    } finally {
      locked.current = false;
      if (valid()) setBusy(false);
    }
  };
  useEffect(() => {
    void run();
  }, []);
  return (
    <View style={styles.taskMenuEditor}>
      {note && (
        <Text accessibilityLiveRegion="polite" style={styles.taskMenuDetail}>
          {t(
            note === "pending"
              ? "task.team_pending_receipt"
              : note === "none"
                ? "task.team_no_receipt"
                : "task.team_read_again",
          )}
        </Text>
      )}
      {form && (
        <>
          <Text style={styles.taskMenuDetail}>
            {t("task.team_review_version", { p0: form.revision })}
          </Text>
          {form.outputs.map((output) => (
            <View key={output.attemptId}>
              <Text style={styles.taskMenuDetail}>
                {t("task.team_review_node", { p0: output.nodeId })}
              </Text>
              <Text selectable style={styles.taskMenuText}>
                {output.text}
              </Text>
            </View>
          ))}
          {decision ? (
            <View style={styles.taskMenuEditor}>
              <Text accessibilityLiveRegion="polite" style={styles.taskMenuText}>
                {t(decision === "approve" ? "task.team_confirm_approve" : "task.team_confirm_reject")}
              </Text>
              <Text style={styles.taskMenuDetail}>{t("task.team_device_confirmation")}</Text>
              <View style={styles.taskMenuEditorActions}>
                <Button
                  testID="team-cancel-review"
                  disabled={busy}
                  onPress={() => setDecision(undefined)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  testID="team-confirm-review"
                  disabled={busy}
                  loading={busy}
                  variant="primary"
                  onPress={() => run(true)}
                >
                  {t("task.team_verify_decision")}
                </Button>
              </View>
            </View>
          ) : (
            <View style={styles.taskMenuEditorActions}>
              <Button testID="team-reject" disabled={busy} onPress={() => setDecision("reject")}>
                {t("task.team_reject_result")}
              </Button>
              <Button testID="team-approve" disabled={busy} onPress={() => setDecision("approve")}>
                {t("task.team_accept_result")}
              </Button>
            </View>
          )}
        </>
      )}
      {!form && (
        <Button testID="team-check-decision" disabled={busy} loading={busy} onPress={() => run()}>
          {t("task.team_check_receipt")}
        </Button>
      )}
    </View>
  );
}

export function TeamStatus({ task }: { task: TaskRuntime }) {
  const { styles, colors } = useTaskAppearance();
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<ProjectSummary>();
  const [snapshot, setSnapshot] = useState<{
    client: TaskRuntime["client"];
    refresh: number;
    current?: () => boolean;
    items?: ProjectSummary[];
  }>();
  const client = task.client;
  const generation = task.clientGeneration;
  const thread = task.getSnapshot().threadId;
  const connected = task.getSnapshot().connected;
  const context = task.reconnectContext;
  useEffect(() => {
    let active = true;
    const owner = captureTaskOwner(task);
    void readTeamProjects(task, () => active)
      .then((items) => {
        if (active) setSnapshot({ client, refresh, current: owner?.current, items });
      })
      .catch(() => {
        if (active) setSnapshot({ client, refresh });
      });
    return () => {
      active = false;
    };
  }, [client, refresh, task, generation, thread, connected, context]);
  if (!connected || !supportsTeamRead(task))
    return <Text style={styles.taskMenuText}>{t("task.team_unavailable")}</Text>;
  if (!snapshot || snapshot.client !== client || snapshot.refresh !== refresh)
    return <ActivityIndicator color={colors.textMuted} />;
  const items = snapshot.current?.() ? snapshot.items : undefined;
  return (
    <>
      {!items?.length && (
        <Text style={styles.taskMenuText}>{t(items ? "task.team_empty" : "task.team_unavailable")}</Text>
      )}
      {items?.map((item, index) => (
        <View key={index} style={styles.taskMenuAction}>
          <View style={styles.taskMenuActionCopy}>
            <Text style={styles.taskMenuText}>{item.title}</Text>
            <Text style={styles.taskMenuDetail}>
              {t(
                Object.hasOwn(states, item.state)
                  ? states[item.state as keyof typeof states]
                  : "task.team_unconfirmed",
              )}{" "}
              · {t("task.team_counts", { p0: item.nodes, p1: item.attempts })}
            </Text>
            {item.artifacts && selected !== item && (
              <ReportPreview
                key={item.artifacts[0].address.graphId + "-" + item.artifacts[0].address.graphRevision}
                task={task}
                item={item}
                current={() => snapshot.current?.() === true}
              />
            )}
            {item.review &&
              (selected === item ? (
                <ReviewPanel
                  task={task}
                  review={item.review}
                  waiting={item.state === "waiting_review"}
                  current={() => snapshot.current?.() === true}
                  refresh={() => {
                    setSelected(undefined);
                    setRefresh((v) => v + 1);
                  }}
                />
              ) : (
                <Button testID={"team-inspect-" + index} onPress={() => setSelected(item)}>
                  {t(
                    item.state === "waiting_review"
                      ? "task.team_inspect_result"
                      : "task.team_check_receipt",
                  )}
                </Button>
              ))}
          </View>
        </View>
      ))}
      <Button onPress={() => setRefresh((value) => value + 1)}>{t("task.team_refresh")}</Button>
    </>
  );
}
