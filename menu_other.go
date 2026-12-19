//go:build !darwin

package main

// installApplicationMenu is a no-op outside macOS (issue #110): other
// platforms keep wails' DefaultApplicationMenu (File = Quit there). The
// custom File menu (New Window / New Session / Settings) is macOS-only.
func (a *App) installApplicationMenu() {}
