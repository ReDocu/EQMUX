// 명령 기록 (FR-C-26) — 셸 통합(OSC 133)이 알린 명령문 · 종료 코드 · 시각. 원천은 세션 DB의 command 테이블.
// zsh · PowerShell(7 · 5.1) 페인만 표식을 낸다 — 다른 셸의 세션은 늘 빈 목록이다
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./pty";

export interface CommandRecord {
  id: number;
  text: string | null;
  startedAt: number | null;
  endedAt: number | null; // 없으면 도는 중이거나 끝 표식 없이 세션이 끝났다
  exitCode: number | null;
  seqFrom: number | null;
  seqTo: number | null;
}

export async function queryCommands(wsId: string, session: string, limit = 8, beforeId?: number): Promise<CommandRecord[]> {
  if (!isTauri()) return [];
  return invoke<CommandRecord[]>("commands_query", { workspace: wsId, session, beforeId: beforeId ?? null, limit }).catch(
    () => [],
  );
}

/** 걸린 시간 한 낱말 — 1초 미만 'ms', 1분 미만 '초', 그 위는 '분 초' (순수 함수) */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}
