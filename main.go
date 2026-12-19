package main

import (
	"embed"
	"io/fs"
	"log"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed all:frontend/dist
var distAssets embed.FS

// version is the stamped binary version. It is overridden at package time
// via -ldflags "-X main.version=<value>" (scripts/package.sh → build/darwin/
// Taskfile.yml); the value here is only the fallback for plain `go build`
// dev runs. Exposed to the frontend via the app.version command (app.go).
var version = "dev"

func main() {
	// The embedded FS is rooted at the repo; serve the built frontend from
	// its dist subdirectory (index.html at the fs root).
	dist, err := fs.Sub(distAssets, "frontend/dist")
	if err != nil {
		log.Fatal("coconut: assets: ", err)
	}

	// App is the window manager: each window (main + siblings) gets its
	// own engine, event channel, and dialog attachment. It is created
	// before the wails app so it can be listed in Services.
	app := NewApp(nil)

	wailsApp := application.New(application.Options{
		// Display name for the menu bar (App menu title) and About panel
		// (issue #109). The bundle/executable identity stays "coconut"
		// (wails.json name, bin/coconut.app, CFBundleExecutable); the dock/
		// Finder label comes from CFBundleDisplayName, stamped onto the
		// packaged Info.plist by scripts/package.sh.
		Name: "Coconut",
		Assets: application.AssetOptions{
			Handler: application.BundledAssetFileServer(dist),
		},
		Services:   []application.Service{application.NewService(app)},
		OnShutdown: app.shutdown,
	})
	app.Bind(wailsApp)

	// VSCode/Zed look: no native titlebar; traffic lights float over the
	// content, which extends to the window's top edge. The frontend header
	// is the drag region (--wails-draggable).
	win := wailsApp.Window.NewWithOptions(windowOptions("coconut", "main"))
	app.attach(win, nil) // main window: restore the shared last agent

	// Custom macOS menu bar (issue #110): File ▸ New Window ⌘N / New
	// Session ⌘⇧N / Settings ⌘, / Close Window ⌘W, plus the built-in
	// App/Edit/View/Window/Help roles. No-op on other platforms.
	app.installApplicationMenu()

	if err := wailsApp.Run(); err != nil {
		log.Fatal("coconut: ", err)
	}
}
