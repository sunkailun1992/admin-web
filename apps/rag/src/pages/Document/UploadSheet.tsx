import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  UploadDropzone,
} from '@admin-web/ui';
import { zodResolver } from '@hookform/resolvers/zod';
import { ChevronDown, FileText, Upload } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import { Controller, useForm, type Control } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { Notice } from '../../components/Notice.tsx';
import { createDocumentRequestGate } from '../../lib/documentModel.ts';
import {
  findUploadedTask,
  isIngestionActive,
  readRagIngestion,
  uploadRejection,
  type UploadAttempt,
} from '../../lib/ingestionModel.ts';
import {
  RAG_UPLOAD_ACCEPT,
  validateRagUpload,
} from '../../lib/uploadValidation.ts';
import { listRagIngestions, uploadRagDocument } from '../../services/rag.ts';
import type { RagIngestionTaskVO } from '../../services/types.ts';
import { IngestionProgress } from './IngestionProgress.tsx';
import { useLatest } from './useLatest.ts';

const CODE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_KNOWLEDGE_BASE = 'general-knowledge';

type UploadValues = {
  knowledgeBase: string;
  title: string;
  documentCode: string;
};

/** 没传成功：服务端拒绝了（带原因）、服务端没收到、说不准（可以再查一次）。 */
type UploadFailure =
  | { kind: 'rejected'; message: string }
  | { kind: 'notReceived' }
  | { kind: 'unknown'; attempt: UploadAttempt; error: unknown };

function TextInput({
  control,
  name,
  label,
  description,
  disabled,
  ...input
}: {
  control: Control<UploadValues>;
  name: keyof UploadValues;
  label: string;
  description?: string;
  disabled: boolean;
} & Omit<ComponentProps<'input'>, 'name' | 'value' | 'onChange' | 'disabled'>) {
  const id = useId();
  return (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          <Input
            id={id}
            aria-invalid={fieldState.invalid}
            disabled={disabled}
            {...input}
            {...field}
          />
          {description ? (
            <FieldDescription>{description}</FieldDescription>
          ) : null}
          {fieldState.invalid ? (
            <FieldError errors={[fieldState.error]} />
          ) : null}
        </Field>
      )}
    />
  );
}

/**
 * 上传知识文档：上传前做前置校验；文件传到服务端就存成后台任务，这里接着显示它的进度，随时可以关。
 * 只有正在传文件、或没收到回应正在核对的那几秒不能关。失败时显示后端给的原因；没收到回应的先查任务，
 * 查到就接着显示，不让用户自己去猜。
 */
export function UploadSheet({
  knowledgeBase,
  identityScope,
  tasks,
  stale,
  onClose,
  onAccepted,
  onRetry,
  onDismiss,
}: {
  knowledgeBase?: string;
  identityScope: string;
  /** 页面正在跟的任务；刚传上去的那一条从里面取，进度跟着页面更新。 */
  tasks: readonly RagIngestionTaskVO[];
  /** 最近一次没读到，进度是上一次的结果。 */
  stale: boolean;
  onClose: () => void;
  onAccepted: (task: RagIngestionTaskVO) => void;
  onRetry: (task: RagIngestionTaskVO) => Promise<void>;
  onDismiss: (task: RagIngestionTaskVO) => Promise<void>;
}) {
  const { t } = useTranslation('rag');
  const { t: tc } = useTranslation('common');
  const formId = useId();
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState<string>();
  const [phase, setPhase] = useState<'idle' | 'sending' | 'checking'>('idle');
  const [failure, setFailure] = useState<UploadFailure>();
  const [acceptedId, setAcceptedId] = useState<string>();
  const gate = useRef(createDocumentRequestGate());
  const liveScope = useLatest(identityScope);
  useEffect(() => {
    const current = gate.current;
    return () => current.cancel();
  }, []);

  const schema = useMemo(() => {
    const code = (message: string) =>
      z
        .string()
        .trim()
        .refine((value) => !value || CODE.test(value), message);
    return z.object({
      knowledgeBase: z
        .string()
        .trim()
        .min(1, t('upload.knowledgeBaseRequired'))
        .refine((value) => CODE.test(value), t('upload.codeRule')),
      title: z.string().trim().max(120),
      documentCode: code(t('upload.codeRule')),
    });
  }, [t]);
  const form = useForm<UploadValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      knowledgeBase: knowledgeBase || DEFAULT_KNOWLEDGE_BASE,
      title: '',
      documentCode: '',
    },
  });

  const busy = phase !== 'idle';
  // 任务被放弃后不在 tasks 里了，自然回到表单。
  const accepted = tasks.find((task) => task.id === acceptedId);
  const accept = (task: RagIngestionTaskVO) => {
    setAcceptedId(task.id);
    onAccepted(task);
  };

  /** 没收到上传的回应：查服务端有没有收下这份文件。 */
  const check = async (attempt: UploadAttempt, error: unknown) => {
    const request = gate.current.begin(identityScope);
    setFailure(undefined);
    setPhase('checking');
    const found = await findUploadedTask(attempt, (params) =>
      listRagIngestions(params, request.signal),
    ).catch(() => 'unknown' as const);
    if (!request.isCurrent(liveScope.current)) return;
    setPhase('idle');
    if (found === 'unknown') {
      setFailure({ kind: 'unknown', attempt, error });
    } else if (found === 'missing') {
      const reason = uploadRejection(error, t, true);
      setFailure(
        reason === undefined
          ? { kind: 'notReceived' }
          : { kind: 'rejected', message: reason },
      );
    } else {
      accept(found);
    }
  };

  const upload = async (values: UploadValues) => {
    if (!file) {
      setFileError(t('upload.fileRequired'));
      return;
    }
    const invalid = validateRagUpload(file);
    if (invalid) {
      setFileError(t(`upload.errors.${invalid}`));
      return;
    }
    const request = gate.current.begin(identityScope);
    const attempt: UploadAttempt = {
      file,
      knowledgeBase: values.knowledgeBase,
      startedAt: Date.now(),
    };
    const body = new FormData();
    body.append('file', file);
    body.append('knowledgeBase', values.knowledgeBase);
    if (values.documentCode) body.append('documentCode', values.documentCode);
    if (values.title) body.append('title', values.title);
    setFailure(undefined);
    setPhase('sending');
    try {
      const response = await uploadRagDocument(body, request.signal);
      if (!request.isCurrent(liveScope.current)) return;
      const task = readRagIngestion(response);
      if (!task) throw new Error('Invalid ingestion task');
      setPhase('idle');
      accept(task);
    } catch (error) {
      if (!request.isCurrent(liveScope.current)) return;
      const reason = uploadRejection(error, t);
      if (reason === undefined) {
        await check(attempt, error);
        return;
      }
      setPhase('idle');
      setFailure({ kind: 'rejected', message: reason });
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <SheetContent
        className="rag:overflow-y-auto rag:sm:max-w-xl"
        showCloseButton={!busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <SheetHeader>
          <SheetTitle>{t('upload.title')}</SheetTitle>
          <SheetDescription>{t('upload.description')}</SheetDescription>
        </SheetHeader>
        <div className="rag:flex rag:flex-col rag:gap-4 rag:px-4">
          {accepted ? (
            <>
              <IngestionProgress
                task={accepted}
                onRetry={onRetry}
                onDismiss={onDismiss}
              />
              {stale ? (
                <p className="rag:text-sm rag:text-muted-foreground">
                  {t('ingestion.stale')}
                </p>
              ) : null}
              {isIngestionActive(accepted) ? (
                <p className="rag:text-sm rag:text-muted-foreground">
                  {t('upload.accepted')}
                </p>
              ) : null}
            </>
          ) : (
            <form
              id={formId}
              noValidate
              onSubmit={(event) => void form.handleSubmit(upload)(event)}
              className="rag:flex rag:flex-col rag:gap-4"
            >
              <Field data-invalid={!!fileError}>
                <span className="rag:text-sm rag:font-medium">
                  {t('upload.file')}
                </span>
                <UploadDropzone
                  label={t('upload.dropzone')}
                  accept={RAG_UPLOAD_ACCEPT}
                  hint={t('upload.formats')}
                  disabled={busy}
                  validate={(candidate) => {
                    const invalid = validateRagUpload(candidate);
                    return invalid ? t(`upload.errors.${invalid}`) : undefined;
                  }}
                  onFiles={(files) => {
                    setFile(files[0]);
                    setFileError(undefined);
                    setFailure(undefined);
                  }}
                />
                {file ? (
                  <span className="rag:flex rag:items-center rag:gap-2 rag:text-sm">
                    <FileText aria-hidden="true" className="rag:size-4" />
                    <span className="rag:break-all">{file.name}</span>
                    <Badge variant="secondary">{t('upload.selected')}</Badge>
                  </span>
                ) : null}
                {fileError ? <FieldError>{fileError}</FieldError> : null}
              </Field>
              <TextInput
                control={form.control}
                name="knowledgeBase"
                label={t('upload.knowledgeBase')}
                maxLength={64}
                disabled={busy}
              />
              <TextInput
                control={form.control}
                name="title"
                label={t('upload.titleField')}
                placeholder={t('upload.titlePlaceholder')}
                maxLength={120}
                disabled={busy}
              />
              <TextInput
                control={form.control}
                name="documentCode"
                label={t('upload.documentCode')}
                placeholder={t('upload.documentCodePlaceholder')}
                description={t('upload.documentCodeHint')}
                maxLength={64}
                disabled={busy}
              />
              <Collapsible>
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="rag:group rag:-ml-2"
                  >
                    {t('upload.helpTitle')}
                    <ChevronDown
                      aria-hidden="true"
                      className="rag:transition-transform rag:group-data-[state=open]:rotate-180"
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="rag:pt-1 rag:text-sm rag:text-muted-foreground">
                  {t('upload.help')}
                </CollapsibleContent>
              </Collapsible>
              {busy ? (
                <Notice
                  tone="info"
                  title={t(
                    phase === 'sending'
                      ? 'upload.uploading'
                      : 'upload.checking',
                  )}
                />
              ) : null}
              {failure?.kind === 'rejected' ? (
                <Notice
                  tone="error"
                  title={t('upload.rejected')}
                  description={failure.message}
                />
              ) : null}
              {failure?.kind === 'notReceived' ? (
                <Notice
                  tone="error"
                  title={t('upload.notReceived')}
                  description={t('upload.notReceivedDescription')}
                />
              ) : null}
              {failure?.kind === 'unknown' ? (
                <Notice
                  tone="warning"
                  title={t('upload.unknown')}
                  description={t('upload.unknownDescription')}
                  action={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void check(failure.attempt, failure.error)}
                    >
                      {t('upload.checkAgain')}
                    </Button>
                  }
                />
              ) : null}
            </form>
          )}
        </div>
        <SheetFooter className="rag:flex-row rag:justify-end">
          <Button variant="outline" onClick={onClose} disabled={busy}>
            {tc('actions.close')}
          </Button>
          {accepted ? (
            <Button
              onClick={() => {
                setAcceptedId(undefined);
                setFile(undefined);
                form.setValue('title', '');
                form.setValue('documentCode', '');
              }}
            >
              {t('upload.continue')}
            </Button>
          ) : (
            <Button
              type="submit"
              form={formId}
              disabled={busy}
              aria-busy={busy}
            >
              <Upload aria-hidden="true" />
              {t('upload.submit')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
