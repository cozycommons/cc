import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Camera, Trash2, X } from 'lucide-react';
import { useSupabase } from '../../../contexts/SupabaseContext';
import {
  COMMENT_IMAGE_MAX_EDGE,
  COMMENT_THUMB_MAX_EDGE,
  compactImageVariants,
  uniqueImageFolder,
} from '../../imageUpload.js';
import { diceV2Api, useDiceQuery } from '../client.js';
import { FinalBoard } from '../components/Board.jsx';
import { CozyTable } from '../components/CozyTable.jsx';
import PhotoStrip from '../components/PhotoStrip.jsx';
import { ConfirmDialog, ErrorBanner, PlayerAvatar, QueryState } from '../components/Primitives.jsx';
import { dayLabel, newRequestKey } from '../format.js';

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

  const game = gameQuery.data;
  if (!game) {
    return <QueryState query={gameQuery} errorTitle={gameQuery.error?.status === 404 ? 'Match not found' : 'Couldn’t load this match'} />;
  }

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
      await diceV2Api.deleteGame(auth.token, game.id, newRequestKey());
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
    <div className="dv-stack">
      <div className="dv-stack-sm">
        <div className="dv-section-head">
          <p className="dv-note">{dayLabel(game.played_at || game.created_at)}, {game.ranked ? 'ranked' : 'unranked'}</p>
          {game.source_live_match_id && <Link to={`/dice/live/${game.source_live_match_id}`} className="dv-link">See every throw</Link>}
        </div>
        <CozyTable><FinalBoard game={game} /></CozyTable>
      </div>

      <section className="dv-section" aria-label="Photos and comments">
        <div className="dv-stack-md">
          {matchPhotos.length > 0 && <PhotoStrip photos={matchPhotos} layout="grid" />}

          {auth.token && (
            <form className="dv-stack-sm" onSubmit={handlePostComment}>
              <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" aria-label="Choose a photo" onChange={handleImagePick} />
              {imagePreview ? (
                <div className="dv-photo" style={{ cursor: 'default' }}>
                  <img src={imagePreview} alt="Your selected photo" style={{ maxHeight: 320 }} />
                  <button type="button" aria-label="Remove selected photo" className="dv-icon-btn dv-photo-clear" onClick={clearImage}><X size={22} /></button>
                </div>
              ) : (
                <button type="button" className="dv-btn dv-btn-lg dv-btn-block" onClick={() => fileInputRef.current?.click()}>
                  <Camera size={22} />
                  Add a photo
                </button>
              )}
              <div className="flex gap-2">
                <input type="text" className="dv-input" aria-label="Comment" placeholder={imagePreview ? 'Add a caption' : 'Say something'} value={commentBody} onChange={(event) => setCommentBody(event.target.value)} />
                {(commentBody.trim() || imageFile) && (
                  <button type="submit" disabled={posting} className="dv-btn dv-btn-primary" style={{ flex: 'none' }}>{posting ? 'Posting…' : 'Post'}</button>
                )}
              </div>
            </form>
          )}
          <ErrorBanner error={commentsQuery.error} title="Couldn’t load comments" onRetry={commentsQuery.reload} />
          <ErrorBanner error={commentError} title="Couldn’t update comments" />

          {comments.length > 0 && (
            <ul className="dv-list">
              {comments.map((comment) => (
                <li key={comment.id} className="dv-row dv-comment">
                  <PlayerAvatar id={comment.user_id} name={comment.author_name} url={comment.author_avatar_url} size={36} />
                  <div className="dv-row-body">
                    <p className="dv-row-title">{comment.author_name || 'Player'}</p>
                    <p style={{ overflowWrap: 'anywhere' }}>{comment.body || (comment.image_url ? 'Added a photo' : '')}</p>
                  </div>
                  {auth.user && (auth.isAdmin || comment.user_id === auth.user.id) && (
                    <button type="button" aria-label={`Delete comment by ${comment.author_name || 'Player'}`} className="dv-icon-btn dv-icon-btn-end" style={{ color: 'var(--ink-3)' }} onClick={() => handleDeleteComment(comment.id)}>
                      <Trash2 size={18} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {canEdit && (
        <div className="dv-stack-sm">
          <ErrorBanner error={deleteError} title="Couldn’t delete the match" />
          <div className="dv-list">
            {!game.source_live_match_id && <Link to={`/dice/game/${game.id}/edit`} className="dv-row dv-row-title">Edit match</Link>}
            <button type="button" className="dv-row dv-row-title dv-btn-danger" onClick={() => setConfirmDelete(true)}>Delete match</button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Delete this match?"
        message="Everyone’s Elo is recalculated as if it never happened. This can’t be undone."
        confirmLabel="Delete match"
        destructive
        busy={deleting}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
      />
    </div>
  );
}
