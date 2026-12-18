export const SURVEY_SCHEMA_VERSION = 1;

export type SurveyQuestionType =
  | "single"
  | "multiple"
  | "text"
  | "long_text"
  | "number"
  | "boolean"
  | "yes_no"
  | "rating"
  | "matrix"
  | "date"
  | "time"
  | "file"
  | "image"
  | "video"
  | "audio"
  | "note"
  | "scene"
  | "game";

/** 小游戏题配置（settings.game）：指向小游戏区的一个任务包。 */
export interface SurveyGameSettings {
  packId: number;
}

export type MediaType = "photo" | "video" | "audio" | "voice" | "animation" | "gif" | "sticker" | "document";

export interface SurveyMedia {
  id: string;
  type: MediaType;
  source: "telegram" | "r2" | "url";
  telegram_file_id?: string;
  telegram_file_unique_id?: string;
  url?: string;
  storage_key?: string;
  mime_type?: string;
  file_name?: string;
  caption?: string;
  width?: number;
  height?: number;
  duration?: number;
  size?: number;
}

export interface SurveyOption {
  id: string;
  label: string;
  value: string;
  order: number;
  media?: SurveyMedia[];
}

export interface SurveyValidation {
  min_length?: number;
  max_length?: number;
  min?: number;
  max?: number;
  decimal?: boolean;
  min_selections?: number;
  max_selections?: number;
  allowed_mime_types?: string[];
  max_count?: number;
  max_size_mb?: number;
}

/**
 * Jump rules carried through the import format. Ids are authoring-time string
 * ids (question/option ids as they appear in the same JSON); import remaps
 * them to numeric row ids on save. Mirrors the runtime condition_json shape
 * (see src/survey/engine.ts), with one import-format extension: answerRules
 * `equals` may reference an option id of the ruled question instead of a
 * numeric option id.
 */
export interface SurveyCondition {
  kind?: "option_equals";
  /** Legacy single-rule shape (first matching option jumps). */
  optionId?: string;
  targetQuestionId?: string;
  /** Explicit fallback jump when no rule matches. */
  skipToQuestionId?: string | null;
  /** Option-driven jumps: selecting the option continues at the target. */
  rules?: Array<{ optionId: string; targetQuestionId: string }>;
  /** State-driven jumps evaluated against accumulated answers. */
  answerRules?: Array<{ questionId: string; equals: number | string; targetQuestionId: string }>;
}

export interface SurveyQuestion {
  id: string;
  type: SurveyQuestionType;
  title: string;
  description?: string;
  required: boolean | null;
  order: number;
  page_id?: string;
  options: SurveyOption[];
  media: SurveyMedia[];
  validation?: SurveyValidation;
  condition?: SurveyCondition;
  settings?: Record<string, unknown>;
  help_text?: string;
  placeholder?: string;
}

export interface SurveyPage {
  id: string;
  title?: string;
  description?: string;
  order: number;
}

export interface SurveySettings {
  anonymous: boolean;
  allow_multiple: boolean;
  max_responses: number;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  show_progress: boolean;
  allow_back: boolean;
  allow_resume: boolean;
}

export interface SurveyMetadata {
  source?: "pdf" | "telegram" | "json" | "microsoft_forms" | "jiuzhichat_forms";
  original_text?: string;
  confidence?: number;
  warnings?: string[];
}

export interface UnifiedSurvey {
  schema_version: typeof SURVEY_SCHEMA_VERSION;
  survey: {
    id: string;
    title: string;
    description?: string;
    cover?: SurveyMedia | null;
    pages: SurveyPage[];
    questions: SurveyQuestion[];
    settings: SurveySettings;
    metadata?: SurveyMetadata;
  };
}

export interface UnifiedSurveyImport {
  schema_version: number;
  survey: {
    title: string;
    description?: string;
    cover?: SurveyMedia | null;
    pages: SurveyPage[];
    questions: SurveyQuestion[];
    settings?: Partial<SurveySettings>;
    metadata?: SurveyMetadata;
  };
}
