package keystore

import "testing"

type busyStore struct {
	*Memory
}

func (s busyStore) Set(name string, data []byte) error {
	if err := s.Memory.Set(name, data); err != nil {
		return err
	}
	Probe(s.Memory)
	return nil
}

func TestProbeSurvivesAnotherProcessProbing(t *testing.T) {
	m := &Memory{}
	if !Probe(busyStore{Memory: m}) {
		t.Fatal("a probe in another process made this one fail")
	}
	if len(m.Entries) != 0 {
		t.Fatalf("probe left entries: %v", m.Entries)
	}
}
