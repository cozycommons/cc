//go:build !linux

package main

func currentRSSBytes() uint64 {
	return 0
}
