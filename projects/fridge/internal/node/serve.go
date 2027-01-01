package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cozycommons/cc/projects/fridge/internal/drive"
)

var ErrDriveChanged = errors.New("node: Drive credentials changed")

const (
	taskLease    = 30 * time.Second
	taskBeat     = 5 * time.Second
	taskBeatWait = 20 * time.Second
	claimHold    = 20 * time.Second
)

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

type MemberReader interface {
	StreamMember(ctx context.Context, objectSHA256, path string, w io.Writer) error
}

type ServeOptions struct {
	Members  MemberReader
	Sync     func(ctx context.Context) (applied int, err error)
	SyncBeat time.Duration
	Thaws    int
	Hold     time.Duration
	Idle     time.Duration
	Beat     time.Duration
	TaskBeat time.Duration
	Chunk    int64
	Backoff  time.Duration
	Code     func(error) string
}

func (o *ServeOptions) defaults() {
	if o.Thaws <= 0 {
		o.Thaws = 4
	}
	if o.Hold == 0 {
		o.Hold = claimHold
	}
	if o.Idle == 0 {
		o.Idle = 5 * time.Second
	}
	if o.Beat == 0 {
		o.Beat = time.Minute
	}
	if o.SyncBeat == 0 {
		o.SyncBeat = 5 * time.Minute
	}
	if o.TaskBeat == 0 {
		o.TaskBeat = taskBeat
	}
	if o.Code == nil {
		o.Code = func(error) string { return "failed" }
	}
}

type ThawParams struct {
	ItemID string `json:"item_id"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Offset int64  `json:"offset"`
}

type serveLog struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *serveLog) event(v map[string]any) {
	data, err := json.Marshal(v)
	if err != nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintln(l.w, string(data))
}

func Serve(ctx context.Context, e Env, o ServeOptions) error {
	e.defaults()
	o.defaults()
	state, err := LoadState(e.Paths)
	if err != nil {
		return err
	}
	c := e.Client(state.Server, state.NodeToken)
	log := &serveLog{w: e.Log}
	creds, driveErr := drive.LoadCredentials(e.Paths)
	owner, idErr := readIdentity(e.Paths)
	hasDrive := idErr == nil && o.Members != nil
	var driveRejected atomic.Bool
	kinds := []string{"thaw"}
	if driveErr == nil && idErr == nil {
		kinds = append(kinds, "handoff")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	fatal := make(chan error, 1)
	stop := func(err error) {
		select {
		case fatal <- err:
		default:
		}
		cancel()
	}
	go func() {
		for {
			_, err := c.Heartbeat(ctx, hasDrive && !driveRejected.Load(), e.Version)
			if errors.Is(err, ErrUnauthorized) {
				stop(err)
				return
			}
			if err != nil && ctx.Err() == nil {
				log.event(map[string]any{"event": "heartbeat", "code": o.Code(err)})
			}
			if wait(ctx, o.Beat) != nil {
				return
			}
		}
	}()
	loginChanged := func() bool {
		received, err := receiveDrive(ctx, e.Paths, c)
		if received || (err != nil && !errors.Is(err, ErrUnavailable) && !errors.Is(err, ErrRateLimited) && ctx.Err() == nil) {
			log.event(map[string]any{"event": "drive_login", "ok": received, "code": eventCode(o, err)})
		}
		stored, err := drive.LoadCredentials(e.Paths)
		return err == nil && (driveErr != nil || stored.Token.RefreshToken != creds.Token.RefreshToken)
	}
	if loginChanged() {
		return ErrDriveChanged
	}
	driveChanged := make(chan struct{})
	go func() {
		for wait(ctx, o.Beat) == nil {
			if loginChanged() {
				close(driveChanged)
				return
			}
			if driveRejected.Load() && driveAnswers(ctx, e) {
				driveRejected.Store(false)
			}
		}
	}()
	log.event(map[string]any{"event": "serve", "node_id": state.NodeID, "has_drive": hasDrive})
	if !hasDrive {
		select {
		case <-ctx.Done():
			return firstErr(fatal)
		case <-driveChanged:
			return ErrDriveChanged
		}
	}
	slots := make(chan struct{}, o.Thaws)
	var running sync.WaitGroup
	defer running.Wait()
	if o.Sync != nil {
		syncCtx, stopSync := context.WithCancel(ctx)
		synced := make(chan struct{})
		defer func() {
			stopSync()
			<-synced
		}()
		go func() {
			defer close(synced)
			for syncCtx.Err() == nil {
				applied, err := o.Sync(syncCtx)
				if syncCtx.Err() == nil && (err != nil || applied > 0) {
					log.event(map[string]any{"event": "sync", "ok": err == nil, "code": eventCode(o, err), "segments": applied})
				}
				wait(syncCtx, o.SyncBeat)
			}
		}()
	}
	for ctx.Err() == nil {
		select {
		case <-driveChanged:
			return ErrDriveChanged
		default:
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			continue
		}
		if driveRejected.Load() {
			<-slots
			wait(ctx, o.Idle)
			continue
		}
		asked := time.Now()
		task, err := c.Claim(ctx, o.Hold, kinds...)
		if err != nil || task == nil {
			<-slots
			if errors.Is(err, ErrUnauthorized) {
				stop(err)
				break
			}
			if err != nil && ctx.Err() == nil {
				log.event(map[string]any{"event": "claim", "code": o.Code(err)})
			}
			wait(ctx, o.Idle-time.Since(asked))
			continue
		}
		switch task.Kind {
		case "handoff":
			_, err := serveHandoff(ctx, c, *task, creds, owner)
			log.event(map[string]any{"event": "handoff", "task_id": task.ID, "ok": err == nil, "code": eventCode(o, err)})
			<-slots
		case "thaw":
			running.Add(1)
			go func(t Task) {
				defer running.Done()
				defer func() { <-slots }()
				started := time.Now()
				err := runThaw(ctx, c, t, o)
				if errors.Is(err, drive.ErrUnauthorized) {
					driveRejected.Store(true)
				}
				log.event(map[string]any{"event": "thaw", "task_id": t.ID, "ok": err == nil, "code": eventCode(o, err), "ms": time.Since(started).Milliseconds()})
			}(*task)
		default:
			c.Fail(ctx, task.ID, "unsupported")
			<-slots
		}
	}
	return firstErr(fatal)
}

func driveAnswers(ctx context.Context, e Env) bool {
	f, err := e.OpenFreezer(ctx)
	return err == nil && f.Ping(ctx) == nil
}

func firstErr(fatal chan error) error {
	select {
	case err := <-fatal:
		return err
	default:
		return nil
	}
}

func eventCode(o ServeOptions, err error) string {
	if err == nil {
		return ""
	}
	return o.Code(err)
}

func runThaw(ctx context.Context, c *Client, t Task, o ServeOptions) error {
	var p ThawParams
	if json.Unmarshal(t.Params, &p) != nil || !itemID.MatchString(p.ItemID) || p.Path == "" || p.Size < 0 || !sha256Hex.MatchString(t.SHA256) {
		c.Fail(ctx, t.ID, "bad_task")
		return ErrBadTask
	}
	lctx, cancel := context.WithCancel(ctx)
	defer cancel()
	lost := make(chan struct{})
	go func() {
		for {
			beat, done := context.WithTimeout(lctx, taskBeatWait)
			err := c.TaskHeartbeat(beat, t.ID, taskLease)
			done()
			if errors.Is(err, ErrConflict) || errors.Is(err, ErrNotFound) {
				close(lost)
				cancel()
				return
			}
			if wait(lctx, o.TaskBeat) != nil {
				return
			}
		}
	}()
	up := Upload{
		Client:  c,
		Item:    p.ItemID,
		Size:    p.Size,
		Chunk:   o.Chunk,
		Backoff: o.Backoff,
		Stream: func(ctx context.Context, w io.Writer) error {
			return o.Members.StreamMember(ctx, t.SHA256, p.Path, w)
		},
	}
	_, err := up.Run(lctx)
	cancel()
	select {
	case <-lost:
		return ErrConflict
	default:
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		c.Fail(ctx, t.ID, o.Code(err))
		return err
	}
	return c.Complete(ctx, t.ID, map[string]int64{"bytes": p.Size})
}
