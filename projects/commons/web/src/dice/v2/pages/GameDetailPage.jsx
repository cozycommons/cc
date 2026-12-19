import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Camera, MessageSquare, Send, Trash2, X } from 'lucide-react';
import { useSupabase } from '../../../contexts/SupabaseContext';
import {
  COMMENT_IMAGE_MAX_EDGE,
  COMMENT_THUMB_MAX_EDGE,
  compactImageVariants,
  imageVariantUrl,
  uniqueImageFolder,
} from '../../imageUpload.js';
import { diceV2Api, useDiceQuery } from '../client.js';
import PhotoStrip, { PhotoLightbox } from '../components/PhotoStrip.jsx';
import {
  ConfirmDialog,
  ErrorBanner,
  LoadingSkeleton,
  PlayerAvatar,
} from '../components/Primitives.jsx';

const COMMENT_IMAGE_BUCKET = 'dice-comment-photos';

export default function GameDetailPage({ auth }) {
  const { gameId } = useParams();
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const fileInputRef = useRef(null);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState(null);
  const [posting, setPosting] = useState(false);
  const [commentError, setCommentError] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState(null);

  useEffect(() => () => {
    if (imagePreview) URL.revokeObjectURL(imagePreview);
  }, [imagePreview]);

  const gameQuery = useDiceQuery(
    'games',
    `detail:${gameId}:${auth.user?.id || 'anon'}`,
    ({ signal }) => diceV2Api.getGame(gameId, auth.token, { signal }),
  );

  const commentsQuery = useDiceQuery(
    'games',
    `comments:${gameId}`,
    ({ signal }) => diceV2Api.getComments(gameId, auth.token, { signal }),
  );

  if (gameQuery.loading && !gameQuery.data) return <LoadingSkeleton rows={3} />;
  if (gameQuery.error && !gameQuery.data) {
    return (
      <ErrorBanner
        title={gameQuery.error.status === 404 ? 'Match not found' : 'Could not load match'}
        error={gameQuery.error}
        onRetry={gameQuery.reload}
      />
    );
  }

  const game = gameQuery.data;
  if (!game) return null;

  const team1 = (game.players || []).filter((p) => p.team === 1);
  const team2 = (game.players || []).filter((p) => p.team === 2);
  const canEdit = Boolean(
    auth.user && (auth.isAdmin || game.created_by === auth.user.id),
  );
  const comments = commentsQuery.data || [];
  const matchPhotos = comments.filter((c) => c.image_url);

  const clearImage = () => {
    if (imagePreview) URL.revokeObjectURL(imagePreview);
    setImageFile(null);
    setImagePreview(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleImagePick = (e) => {
    const file = e.target.files?.[0] || null;
    if (imagePreview) URL.revokeObjectURL(imagePreview);
    setImageFile(file);
    setImagePreview(file ? URL.createObjectURL(file) : null);
  };

  const handleDelete = async () => {
    if (!auth.token || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      const idempotencyKey = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `del-${Date.now()}`;
      await diceV2Api.deleteGame(auth.token, game.id, idempotencyKey);
      navigate('/dice', { replace: true });
    } catch (err) {
      setDeleteError(err.message || 'Could not delete match.');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const handlePostComment = async (e) => {
    e.preventDefault();
    const trimmed = commentBody.trim();
    if (!auth.token || (!trimmed && !imageFile) || posting) return;
    setPosting(true);
    setCommentError('');
    try {
      let imageUrl = null;
      if (imageFile) {
        if (!supabase) throw new Error('Photo upload is unavailable right now.');
        const [displayImage, thumbnail] = await compactImageVariants(imageFile, [
          { maxEdge: COMMENT_IMAGE_MAX_EDGE },
          { maxEdge: COMMENT_THUMB_MAX_EDGE, quality: 0.74 },
        ]);
        const folder = uniqueImageFolder(auth.user?.id || 'user');
        const uploads = [
          [`${folder}/original`, imageFile, imageFile.type],
          [`${folder}/display.webp`, displayImage, 'image/webp'],
          [`${folder}/thumb.webp`, thumbnail, 'image/webp'],
        ];
        await Promise.all(uploads.map(async ([path, blob, contentType]) => {
          const { error: uploadErr } = await supabase.storage
            .from(COMMENT_IMAGE_BUCKET)
            .upload(path, blob, {
              contentType,
              cacheControl: '31536000',
              upsert: false,
            });
          if (uploadErr) throw uploadErr;
        }));
        const { data } = supabase.storage
          .from(COMMENT_IMAGE_BUCKET)
          .getPublicUrl(`${folder}/display.webp`);
        imageUrl = data.publicUrl;
      }
      await diceV2Api.createComment(auth.token, game.id, {
        body: trimmed || null,
        image_url: imageUrl,
      });
      setCommentBody('');
      clearImage();
      commentsQuery.reload();
    } catch (err) {
      setCommentError(err.message || 'Could not post comment.');
    } finally {
      setPosting(false);
    }
  };

  const handleDeleteComment = async (commentId) => {
    if (!auth.token) return;
    try {
      await diceV2Api.deleteComment(auth.token, commentId);
      commentsQuery.reload();
    } catch (err) {
      setCommentError(err.message || 'Could not delete comment.');
    }
  };

  return (
    <div className="space-y-4">
      <section className="dice-v2-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="dice-v2-label">{game.ranked ? 'Ranked Match' : 'Unranked Match'}</span>
          {game.source_live_match_id && (
            <Link
              to={`/dice/live/${game.source_live_match_id}`}
              className="text-xs font-semibold underline"
              style={{ color: 'var(--dice-sky)' }}
            >
              Open referee log
            </Link>
          )}
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
          <div className="space-y-2">
            {team1.map((p) => (
              <div key={p.user_id} className="flex items-center gap-2 min-w-0">
                <PlayerAvatar name={p.display_name} url={p.avatar_url} size={32} />
                <span className="text-sm font-semibold truncate">{p.display_name}</span>
              </div>
            ))}
          </div>
          <p className="dice-v2-display text-5xl dice-v2-mono px-2">
            {game.team1_score}–{game.team2_score}
          </p>
          <div className="space-y-2">
            {team2.map((p) => (
              <div key={p.user_id} className="flex items-center justify-end gap-2 min-w-0">
                <span className="text-sm font-semibold truncate text-right">{p.display_name}</span>
                <PlayerAvatar name={p.display_name} url={p.avatar_url} size={32} />
              </div>
            ))}
          </div>
        </div>

        {deleteError && <ErrorBanner error={deleteError} title="Delete failed" />}

        {canEdit && (
          <div className="flex items-center justify-end gap-2 pt-2" style={{ borderTop: '1px solid var(--dice-border)' }}>
            {!game.source_live_match_id && (
              <Link to={`/dice/game/${game.id}/edit`} className="dice-v2-btn dice-v2-btn-secondary">
                Edit
              </Link>
            )}
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="dice-v2-btn dice-v2-btn-ghost"
              style={{ color: 'var(--dice-danger)' }}
            >
              <Trash2 className="w-4 h-4" />
              Delete
            </button>
          </div>
        )}
      </section>

      {/* Match Photos Grid */}
      {matchPhotos.length > 0 && (
        <section className="dice-v2-card p-4 space-y-3">
          <h2 className="dice-v2-label flex items-center gap-1.5">
            <Camera className="w-3.5 h-3.5" style={{ color: 'var(--dice-clay)' }} />
            Match Photos ({matchPhotos.length})
          </h2>
          <PhotoStrip photos={matchPhotos} layout="grid" />
        </section>
      )}

      {/* Comments & Photo Upload */}
      <section className="dice-v2-card p-4 space-y-3">
        <h2 className="dice-v2-label flex items-center gap-1.5">
          <MessageSquare className="w-3.5 h-3.5" />
          Comments & Photos ({comments.length})
        </h2>

        {comments.length === 0 ? (
          <p className="text-sm py-2" style={{ color: 'var(--dice-ink-secondary)' }}>
            Add a match photo or note below.
          </p>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--dice-border)' }}>
            {comments.map((c) => {
              const photoIdx = c.image_url ? matchPhotos.findIndex((p) => p.id === c.id) : -1;
              const canDeleteComment = Boolean(
                auth.user && (auth.isAdmin || c.user_id === auth.user.id),
              );
              return (
                <div key={c.id} className="py-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <PlayerAvatar name={c.author_name || 'Player'} url={c.author_avatar_url} size={24} />
                      <p className="text-xs font-bold truncate">{c.author_name || 'Player'}</p>
                    </div>
                    {canDeleteComment && (
                      <button
                        type="button"
                        aria-label="Delete comment"
                        onClick={() => handleDeleteComment(c.id)}
                        className="text-xs font-medium px-2 py-1 rounded-lg"
                        style={{ color: 'var(--dice-ink-muted)' }}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  {c.body && <p className="text-sm">{c.body}</p>}
                  {c.image_url && (
                    <button
                      type="button"
                      onClick={() => setLightboxIndex(photoIdx >= 0 ? photoIdx : 0)}
                      className="block rounded-xl overflow-hidden"
                      style={{ border: '1px solid var(--dice-border)' }}
                    >
                      <img
                        src={imageVariantUrl(c.image_url, 'thumb')}
                        alt={c.body || 'Comment photo'}
                        loading="lazy"
                        className="max-h-56 w-auto object-cover"
                      />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {auth.token && (
          <form className="space-y-2.5 pt-2" onSubmit={handlePostComment}>
            {imagePreview && (
              <div className="relative inline-block">
                <img
                  src={imagePreview}
                  alt="Selected photo preview"
                  className="h-24 w-24 object-cover rounded-xl"
                  style={{ border: '1px solid var(--dice-border)' }}
                />
                <button
                  type="button"
                  aria-label="Remove selected photo"
                  onClick={clearImage}
                  className="absolute -top-2 -right-2 rounded-full inline-flex items-center justify-center"
                  style={{ width: 28, height: 28, background: 'var(--dice-surface-strong)', color: '#fff' }}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="flex gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={handleImagePick}
              />
              <button
                type="button"
                aria-label="Attach photo"
                onClick={() => fileInputRef.current?.click()}
                className="dice-v2-btn dice-v2-btn-secondary shrink-0"
                style={{ width: 44, padding: 0 }}
              >
                <Camera className="w-5 h-5" />
              </button>
              <input
                type="text"
                className="dice-v2-input flex-1"
                placeholder="Add a comment or photo…"
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
              />
              <button
                type="submit"
                disabled={posting || (!commentBody.trim() && !imageFile)}
                aria-label="Send comment"
                className="dice-v2-btn dice-v2-btn-primary shrink-0"
                style={{ width: 44, padding: 0 }}
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </form>
        )}
        {commentError && <ErrorBanner error={commentError} />}
      </section>

      <PhotoLightbox
        photos={matchPhotos}
        index={lightboxIndex}
        onChangeIndex={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title="Delete match?"
        message="This removes the match and recalculates affected Elo ratings."
        confirmLabel="Delete match"
        destructive
        busy={deleting}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
      />
    </div>
  );
}
