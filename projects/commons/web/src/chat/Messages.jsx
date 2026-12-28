import React, { useEffect, useRef, useState } from 'react';
import { Bot, Check, Download, Paperclip, Send, ThumbsUp, X } from 'lucide-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import RenderBoundary from '../json-render/RenderBoundary.jsx';
import { LIMITS } from '../json-render/limits.js';
import { chatRequest } from './chat.js';

const timestamp = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const markdownPlugins = [remarkGfm];
const CozyView = React.lazy(() => import('../json-render/CozyView.jsx'));

function jsonRenderFence(node) {
  if (node?.tagName !== 'pre' || node.children.length !== 1) return null;
  const [code] = node.children;
  if (code.tagName !== 'code' || !Array.isArray(code.properties.className)
    || !code.properties.className.includes('language-json-render')
    || code.children.some(child => child.type !== 'text')) return null;
  return code.children.map(child => child.value).join('');
}

function limitJsonRenderFences() {
  return tree => {
    let count = 0;
    function visit(node) {
      if (count >= LIMITS.maxBlocksPerMessage) return;
      if (jsonRenderFence(node) !== null) {
        node.data = { ...node.data, renderCozySpec: true };
        count += 1;
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

const rehypePlugins = [limitJsonRenderFences];

function ChatJsonRenderBlock({ raw, fallback }) {
  return <RenderBoundary key={raw} fallback={fallback}>
    <React.Suspense fallback={fallback}><CozyView raw={raw} fallback={fallback} /></React.Suspense>
  </RenderBoundary>;
}
const markdownComponents = {
  pre: ({ node, children }) => {
    const fallback = <pre>{children}</pre>;
    const raw = node?.data?.renderCozySpec ? jsonRenderFence(node) : null;
    return raw === null ? fallback : <ChatJsonRenderBlock raw={raw} fallback={fallback} />;
  },
  img: ({ src, alt }) => src ? <a href={src} rel="noreferrer">{alt || 'Image'}</a> : null,
};

export function ChatAvatar({ name, src, agent }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] || '').join('').toLocaleUpperCase();
  const [loadedSource, setLoadedSource] = useState(null);
  return <span aria-hidden="true" className={`chat-avatar${agent ? ' chat-avatar--agent' : ''}`}>
    {initials}
    {src && <img key={src} src={src} alt="" referrerPolicy="no-referrer" hidden={src !== loadedSource}
      onLoad={() => setLoadedSource(src)} onError={() => setLoadedSource(null)} />}
  </span>;
}

function TaskBadge({ task }) {
  const complete = task.state === 'completed';
  return <Badge variant={complete || task.state === 'ready' ? 'default' : 'outline'}>
    {complete && <Check aria-hidden="true" />}
    {task.state.replaceAll('_', ' ')}
  </Badge>;
}

const previewTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const attachmentPath = id => '/attachments/' + encodeURIComponent(id);

function Attachment({ file, profile }) {
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const card = useRef(null);
  const { id, name, type } = file;

  useEffect(() => {
    if (!previewTypes.has(type)) return;
    const controller = new AbortController();
    let url;
    function load() {
      chatRequest(attachmentPath(id), { signal: controller.signal, profile }).then(blob => {
        if (controller.signal.aborted || !previewTypes.has(blob.type)) return;
        url = URL.createObjectURL(blob);
        setPreview({ id, profile, url });
      }).catch(() => {});
    }
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }) : null;
    if (observer) observer.observe(card.current);
    else load();
    return () => {
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, profile, type]);

  async function download() {
    setError('');
    try {
      const blob = await chatRequest(attachmentPath(id), { profile });
      const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setError(error.message);
    }
  }

  return <li ref={card} className="chat-attachment">
    {preview?.id === id && preview.profile === profile && <img src={preview.url} alt={name}
      onError={() => setPreview(null)} />}
    <Button variant="ghost" size="sm" aria-label={`Download ${name}`} onClick={download}>
      <Download aria-hidden="true" /><span>{name}</span>
    </Button>
    {error && <p className="chat-error" role="alert">{error}</p>}
  </li>;
}

export function Message({ message, replies, threadHref, onOpen, onEdit, onDelete, onUpdate, me, profile, activity }) {
  const [error, setError] = useState('');
  const author = message.author;
  const name = author?.name || author?.handle || 'Unknown';
  const isAgent = author?.kind === 'agent';
  const stars = message.reactions?.thumbs_up ?? [];
  const reacted = stars.includes(me?.actor);
  const canEdit = Boolean(me) && !message.deleted && message.by?.principal === me?.principal
    && (!profile || message.by?.actor === me?.actor);

  async function toggleReaction() {
    try {
      await chatRequest(`/messages/${encodeURIComponent(message.id)}/reactions`, { profile, body: { emoji: 'thumbs_up', remove: reacted } });
      setError('');
      onUpdate();
    } catch (error) {
      setError(error.message);
    }
  }

  return <article className="chat-message">
    <ChatAvatar name={name} src={author?.avatar} agent={isAgent} />
    <div className="chat-message__content">
      <div className="chat-message__byline">
        <strong>{name}</strong>
        {isAgent && <Badge title={author?.via?.name ? 'Via ' + author.via.name : undefined}><Bot aria-hidden="true" /> Agent</Badge>}
        <time dateTime={message.createdAt}>{timestamp.format(new Date(message.createdAt))}</time>
        {activity && <span className="chat-message__channel">#{message.channel}</span>}
        {message.task && <TaskBadge task={message.task} />}
      </div>
      {message.deleted ? <p className="chat-muted">Message deleted.</p>
        : <div className="chat-markdown"><Markdown remarkPlugins={markdownPlugins} rehypePlugins={rehypePlugins} skipHtml components={markdownComponents}>{message.text}</Markdown></div>}
      {!!message.attachments?.length && !message.deleted && <ul className="chat-attachments" aria-label="Message attachments">
        {message.attachments.map(file => <Attachment key={file.id} file={file} profile={profile} />)}
      </ul>}
      {!message.deleted && <div className="chat-message__actions">
        {threadHref && <Button variant="ghost" size="sm" render={<a href={threadHref} />} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onOpen(event.currentTarget);
        }}>
          {replies ? `${replies} ${replies === 1 ? 'reply' : 'replies'}` : 'Open thread'}
        </Button>}
        <Button variant="ghost" size="sm" title={reacted ? 'Remove thumbs up' : 'React with thumbs up'} aria-label={reacted ? 'Remove thumbs up' : 'React with thumbs up'} aria-pressed={reacted} onClick={toggleReaction}>
          <ThumbsUp size={15} aria-hidden="true" />{stars.length || null}
        </Button>
        {canEdit && <><Button variant="ghost" size="sm" onClick={event => onEdit(message, event.currentTarget)}>Edit</Button><Button variant="ghost" size="sm" onClick={event => onDelete(message, event.currentTarget)}>Delete</Button></>}
      </div>}
      {error && <p className="chat-error" role="alert">{error}</p>}
    </div>
  </article>;
}

export function Composer({ target, label, allowTasks, onPosted, profile }) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [task, setTask] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const id = useRef(null);
  const filePicker = useRef(null);
  const attachButton = useRef(null);
  const errorId = React.useId();
  const busy = useRef(false);
  const uploaded = useRef(new Map());

  function changeText(value) { id.current = null; setText(value); }
  function changeFiles(value) {
    id.current = null;
    for (const file of uploaded.current.keys()) {
      if (!value.includes(file)) uploaded.current.delete(file);
    }
    setFiles(value);
  }

  function selectFiles(event) {
    const selected = [...event.target.files];
    event.target.value = '';
    const accepted = [...files];
    for (const file of selected) {
      if (accepted.length < 10 && file.size > 0 && file.size <= 4 * 1024 * 1024) accepted.push(file);
    }
    setError(accepted.length - files.length === selected.length ? '' : 'Attach up to 10 files, between 1 byte and 4 MiB each.');
    if (accepted.length > files.length) changeFiles(accepted);
  }
  async function submit(event) {
    event.preventDefault();
    if (busy.current || (!text.trim() && !files.length)) return;
    busy.current = true;
    setPending(true);
    setError('');
    id.current ??= crypto.randomUUID();
    try {
      const attachments = [];
      for (const file of files) {
        if (!uploaded.current.has(file)) {
          const { attachment } = await chatRequest('/attachments', { file, profile });
          uploaded.current.set(file, attachment.id);
        }
        attachments.push(uploaded.current.get(file));
      }
      await chatRequest(task ? '/tasks' : '/messages', {
        profile, body: { ...target, text: text.trim(), attachments, id: id.current },
      });
      changeText('');
      changeFiles([]);
      setTask(false);
      onPosted();
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
      busy.current = false;
    }
  }

  return <form className="chat-composer" onSubmit={submit}>
    <Textarea rows={3} aria-label={label} name="message" placeholder={label + '…'} value={text} aria-describedby={error ? errorId : undefined}
      onValueChange={changeText} maxLength={10000} readOnly={pending} onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.form.requestSubmit();
        }
      }} />
    <input ref={filePicker} type="file" name="attachments" hidden multiple disabled={pending} onChange={selectFiles} />
    {files.length > 0 && <ul className="chat-attachments" aria-label="Attachments">
      {files.map((file, index) => <li className="chat-file" key={index}>
        <span>{file.name}</span>
        <Button type="button" size="icon" className="size-7 p-0" variant="ghost" aria-label={`Remove ${file.name}`} disabled={pending} onClick={() => {
          changeFiles(files.filter((_, fileIndex) => index !== fileIndex));
          attachButton.current?.focus();
        }}><X aria-hidden="true" /></Button>
      </li>)}
    </ul>}
    <div className="chat-composer__toolbar">
      <Button ref={attachButton} type="button" variant="ghost" size="icon" className="size-9" aria-label="Attach files" title="Attach files"
        onClick={() => filePicker.current?.click()} disabled={pending}><Paperclip aria-hidden="true" /></Button>
      {allowTasks && <Field>
        <FieldLabel className="chat-task-toggle inline-flex items-center gap-2">
          <Checkbox checked={task} disabled={pending} onCheckedChange={checked => { id.current = null; setTask(checked === true); }} />
          Post as task
        </FieldLabel>
      </Field>}
      <Button type="submit" data-agent-confirm="Posts this message to Cozy Chat" disabled={pending || (!text.trim() && !files.length)}>
        <Send aria-hidden="true" />{pending ? 'Sending…' : target.re ? 'Reply' : 'Send'}
      </Button>
    </div>
    {error && <p id={errorId} className="chat-error text-sm" role="alert">{error}</p>}
  </form>;
}
