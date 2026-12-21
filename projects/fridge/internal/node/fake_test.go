package node

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeNode struct {
	id, name, key, token string
	hasDrive             bool
}

type fakeEnrollment struct {
	name, key, poll string
	polls           int
	state           string
	issued          bool
	nodeID          string
}

type fakeCP struct {
	mu            sync.Mutex
	srv           *httptest.Server
	nodes         map[string]*fakeNode
	enrollments   map[string]*fakeEnrollment
	handoffs      map[string][]map[string]string
	tasks         []map[string]any
	completed     []string
	acks          []string
	enrollCalls   int
	approveAfter  int
	finalState    string
	serverTime    time.Time
	stored        [][]byte
	approveOrigin string
}

func newFakeCP(t *testing.T) *fakeCP {
	f := &fakeCP{nodes: map[string]*fakeNode{}, enrollments: map[string]*fakeEnrollment{}, handoffs: map[string][]map[string]string{}, approveAfter: 2, finalState: "approved"}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeCP) addNode(name, key string, hasDrive bool) *fakeNode {
	n := &fakeNode{id: fmt.Sprintf("node-%d", len(f.nodes)+1), name: name, key: key, token: fmt.Sprintf("fnode_%s_token_%032d", name, len(f.nodes)), hasDrive: hasDrive}
	f.nodes[n.token] = n
	return n
}

func (f *fakeCP) driveReady() bool {
	for _, n := range f.nodes {
		if n.hasDrive {
			return true
		}
	}
	return false
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func (f *fakeCP) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var body map[string]any
	json.NewDecoder(r.Body).Decode(&body)
	p := r.URL.Path
	if p == "/fridge/enroll" && r.Method == http.MethodPost {
		f.enrollCalls++
		id := fmt.Sprintf("enr-%d", f.enrollCalls)
		f.enrollments[id] = &fakeEnrollment{name: body["name"].(string), key: body["age_public_key"].(string), poll: "poll-secret-" + id, state: "pending"}
		origin := f.srv.URL
		if f.approveOrigin != "" {
			origin = f.approveOrigin
		}
		writeJSON(w, map[string]string{"enrollment_id": id, "poll_token": "poll-secret-" + id, "approve_url": origin + "/account#fridge/" + id, "fingerprint": "ab:cd"})
		return
	}
	if strings.HasPrefix(p, "/fridge/enroll/") && strings.HasSuffix(p, "/poll") {
		e := f.enrollments[strings.TrimSuffix(strings.TrimPrefix(p, "/fridge/enroll/"), "/poll")]
		if e == nil || body["poll_token"] != e.poll {
			w.WriteHeader(404)
			return
		}
		e.polls++
		if e.state == "pending" && e.polls > f.approveAfter {
			e.state = f.finalState
			if e.state == "approved" {
				ready := f.driveReady()
				n := f.addNode(e.name, e.key, false)
				e.nodeID = n.id
				if ready {
					f.tasks = append(f.tasks, map[string]any{"task_id": fmt.Sprintf("task-%d", len(f.tasks)+1), "kind": "handoff", "params": map[string]string{"to_node_id": n.id}})
				}
			}
		}
		out := map[string]string{"state": e.state}
		if e.state == "approved" && !e.issued {
			e.issued = true
			for _, n := range f.nodes {
				if n.id == e.nodeID {
					out["node_id"], out["node_token"] = n.id, n.token
				}
			}
		}
		writeJSON(w, out)
		return
	}
	n := f.nodes[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
	if n == nil {
		w.WriteHeader(401)
		writeJSON(w, map[string]any{"error": map[string]string{"code": "<script>HOSTILE</script>"}})
		return
	}
	switch {
	case p == "/fridge/node/me":
		var peers []map[string]any
		for _, o := range f.nodes {
			peers = append(peers, map[string]any{"node_id": o.id, "name": o.name, "age_public_key": o.key, "has_drive": o.hasDrive})
		}
		writeJSON(w, map[string]any{"node_id": n.id, "owner_drive_ready": f.driveReady(), "peers": peers})
	case p == "/fridge/node/heartbeat":
		n.hasDrive = body["has_drive"] == true
		t := f.serverTime
		if t.IsZero() {
			t = time.Now()
		}
		writeJSON(w, map[string]any{"server_time": t.UTC().Format(time.RFC3339)})
	case p == "/fridge/node/tasks/claim":
		for i, t := range f.tasks {
			if t["claimed"] == nil {
				f.tasks[i]["claimed"] = n.id
				writeJSON(w, t)
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case strings.HasPrefix(p, "/fridge/node/tasks/") && strings.HasSuffix(p, "/heartbeat"):
		writeJSON(w, map[string]any{"state": "running"})
	case strings.HasSuffix(p, "/complete"):
		f.completed = append(f.completed, p)
		writeJSON(w, map[string]any{})
	case strings.HasSuffix(p, "/fail"):
		f.completed = append(f.completed, p+":"+fmt.Sprint(body["code"]))
		writeJSON(w, map[string]any{})
	case p == "/fridge/node/handoffs" && r.Method == http.MethodPost:
		to := body["to_node_id"].(string)
		id := fmt.Sprintf("h-%d", len(f.stored)+1)
		f.stored = append(f.stored, []byte(body["sealed_payload"].(string)))
		f.handoffs[to] = append(f.handoffs[to], map[string]string{"handoff_id": id, "from_node_id": n.id, "sealed_payload": body["sealed_payload"].(string)})
		writeJSON(w, map[string]string{"handoff_id": id})
	case p == "/fridge/node/handoffs":
		list := f.handoffs[n.id]
		if list == nil {
			list = []map[string]string{}
		}
		writeJSON(w, list)
	case strings.HasPrefix(p, "/fridge/node/handoffs/") && strings.HasSuffix(p, "/ack"):
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/fridge/node/handoffs/"), "/ack")
		f.acks = append(f.acks, id)
		var keep []map[string]string
		for _, h := range f.handoffs[n.id] {
			if h["handoff_id"] != id {
				keep = append(keep, h)
			}
		}
		f.handoffs[n.id] = keep
		writeJSON(w, map[string]any{})
	default:
		w.WriteHeader(404)
	}
}
