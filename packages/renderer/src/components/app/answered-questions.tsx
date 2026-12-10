import { useId, useState } from "react";
import { Check, ChevronRight, CircleHelp } from "lucide-react";
import type { RunUserInputAnswers, RunUserInputQuestion } from "@buildwarden/shared";
import { cn } from "../../lib/cn";
import { AgentPanel } from "./agent-worklog";

/** Requests the user opened again. Timelines unmount rows that scroll out of view, so a card cannot keep this itself. */
const expandedRequestIds = new Set<string>();

const answerValues = (answer: string | string[] | undefined): string[] =>
  (Array.isArray(answer) ? answer : [answer ?? ""]).map((value) => value.trim()).filter(Boolean);

const summaryLabel = (count: number, answered: boolean, byCoordinator: boolean): string => {
  const questions = count === 1 ? "" : ` ${String(count)} questions`;
  if (!answered) return count === 1 ? "Not answered" : `${String(count)} questions not answered`;
  return `${byCoordinator ? "Coordinator" : "You"} answered${questions}`;
};

/** One choice of an answered question. The chosen ones stand out; the others stay readable. */
const Choice = ({ label, description, chosen }: { label: string; description?: string; chosen: boolean }) => (
  <li className={cn("flex min-w-0 items-start gap-2 rounded-md px-2 py-1", chosen ? "bg-[color:var(--ec-control)]" : null)}>
    {chosen
      ? <Check className="mt-px size-3.5 shrink-0 text-[color:var(--ec-success)]" aria-hidden />
      : <span className="mt-[3px] size-2.5 mx-0.5 shrink-0 rounded-full border border-[color:var(--ec-faint)]" aria-hidden />}
    <span className="min-w-0 flex-1 text-[11px] leading-snug">
      <span className={cn("break-words", chosen ? "font-semibold text-[color:var(--ec-text)]" : "text-[color:var(--ec-muted)]")}>{label}</span>
      {chosen ? <span className="sr-only"> (chosen)</span> : null}
      {description ? <span className="block text-[color:var(--ec-faint)]">{description}</span> : null}
    </span>
  </li>
);

const QuestionDetail = ({ question, answer }: { question: RunUserInputQuestion; answer: string[] }) => {
  const labels = new Set(question.options.map((option) => option.label));
  const ownAnswer = answer.filter((value) => !labels.has(value));
  return (
    <div className="min-w-0">
      {question.header ? <p className="text-[10px] font-semibold text-[color:var(--ec-faint)]">{question.header}</p> : null}
      <p className="whitespace-pre-wrap break-words text-xs font-medium leading-relaxed text-[color:var(--ec-text)]">{question.question}</p>
      <ul className="mt-1 space-y-0.5">
        {question.options.map((option) => (
          <Choice key={option.label} label={option.label} description={option.description} chosen={answer.includes(option.label)} />
        ))}
        {ownAnswer.map((value) => <Choice key={`own:${value}`} label={value} description={question.options.length > 0 ? "Own answer" : undefined} chosen />)}
      </ul>
    </div>
  );
};

/**
 * Questions of the agent that are settled: one line per question with what was decided. Opening it
 * shows the full questions again, with every option and the chosen ones marked.
 */
export const AnsweredQuestions = ({ requestId, questions, answers, answered, byCoordinator = false, timestamp }: {
  requestId: string;
  questions: RunUserInputQuestion[];
  answers: RunUserInputAnswers | null;
  /** False when the run or chat ended, or moved on, without an answer. */
  answered: boolean;
  byCoordinator?: boolean;
  timestamp: string;
}) => {
  const detailId = useId();
  const [expanded, setExpanded] = useState(() => expandedRequestIds.has(requestId));
  const single = questions.length === 1;
  const valuesOf = (question: RunUserInputQuestion) => answerValues(answers?.[question.id]);
  const summaryOf = (question: RunUserInputQuestion) => valuesOf(question).join(", ") || "No answer";

  const toggle = () => {
    if (expanded) expandedRequestIds.delete(requestId);
    else expandedRequestIds.add(requestId);
    setExpanded(!expanded);
  };

  return (
    <AgentPanel className="px-1.5 py-1">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailId}
        title={expanded ? "Hide the options" : "Show the questions and all options"}
        className="group block w-full min-w-0 rounded-md px-1 py-0.5 text-left transition hover:bg-[color:var(--ec-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ec-accent-ring)]"
        onClick={toggle}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[11px]">
          <ChevronRight className={cn("size-3 shrink-0 text-[color:var(--ec-faint)] transition-transform", expanded && "rotate-90")} aria-hidden />
          {answered
            ? <Check className="size-3.5 shrink-0 text-[color:var(--ec-success)]" aria-hidden />
            : <CircleHelp className="size-3.5 shrink-0 text-[color:var(--ec-faint)]" aria-hidden />}
          <span className="shrink-0 text-[color:var(--ec-muted)]">{summaryLabel(questions.length, answered, byCoordinator)}</span>
          {single && !expanded ? (
            <>
              <span className="max-w-[50%] shrink-0 truncate text-[color:var(--ec-faint)]">{questions[0]!.header || questions[0]!.question}</span>
              {answered ? <span className="min-w-0 truncate font-medium text-[color:var(--ec-text)]">{summaryOf(questions[0]!)}</span> : null}
            </>
          ) : null}
          <span className="ml-auto shrink-0 pl-2 text-[10px] text-[color:var(--ec-faint)]">{timestamp}</span>
        </span>
        {!single && !expanded ? (
          <span className="mt-0.5 grid grid-cols-[fit-content(45%)_minmax(0,1fr)] gap-x-3 gap-y-0.5 pl-[18px] text-[11px]">
            {questions.map((question, index) => (
              <span key={`${question.id}:${String(index)}`} className="contents">
                <span className="truncate text-[color:var(--ec-faint)]">{question.header || question.question}</span>
                <span className="truncate font-medium text-[color:var(--ec-text)]">{answered ? summaryOf(question) : ""}</span>
              </span>
            ))}
          </span>
        ) : null}
      </button>
      <div id={detailId} hidden={!expanded} className="space-y-2.5 px-1 pb-1 pl-[22px] pt-1">
        {expanded ? questions.map((question, index) => (
          <QuestionDetail key={`${question.id}:${String(index)}`} question={question} answer={valuesOf(question)} />
        )) : null}
      </div>
    </AgentPanel>
  );
};
