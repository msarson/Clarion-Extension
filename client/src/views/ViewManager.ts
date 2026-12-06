import { commands, window, window as vscodeWindow, workspace, ExtensionContext, TreeView, Range, Uri } from 'vscode';
import { ProjectContentsViewProvider } from './ProjectContentsViewProvider';
import { EditorFollower, OPEN_ENTRY_COMMAND, openEntry, PROJECT_CONTENTS_VIEW_ID } from './ProjectContentsTree';
import { SolutionTreeDataProvider } from '../SolutionTreeDataProvider';
import { StructureViewProvider } from './StructureViewProvider';
import { StatusViewProvider } from '../StatusViewProvider';
import { GraphStatus } from './GraphStatus';
import { SolutionPanel } from '../solution/SolutionPanel';
import { registerSolutionViewCommands, registerStructureViewCommands } from '../commands/ViewCommands';
import LoggerManager from '../utils/LoggerManager';

const logger = LoggerManager.getLogger("ViewManager");
logger.setLevel("error");

// Global references to prevent re-creation
let globalSolutionTreeView: TreeView<any> | undefined;
let globalSolutionProvider: SolutionTreeDataProvider | undefined;
let globalStructureView: TreeView<any> | undefined;
let globalStructureProvider: StructureViewProvider | undefined;
let globalStatusView: TreeView<any> | undefined;
let globalStatusProvider: StatusViewProvider | undefined;
let globalProjectContentsProvider: ProjectContentsViewProvider | undefined;

/**
 * Safely refreshes the solution tree view without re-creating it
 */
export async function refreshSolutionTreeView(): Promise<void> {
    if (globalSolutionProvider) {
        await globalSolutionProvider.refresh();
    }
}

/**
 * Creates the solution tree view
 * @param context - Extension context (optional)
 * @param existingTreeView - Existing tree view reference (optional)
 * @param existingProvider - Existing provider reference (optional)
 * @returns Object containing the tree view and provider
 */
export async function createSolutionTreeView(
    context?: ExtensionContext,
    existingTreeView?: TreeView<any>,
    existingProvider?: SolutionTreeDataProvider
): Promise<{ treeView: TreeView<any>; provider: SolutionTreeDataProvider }> {
    // ✅ Use global references if available
    if (globalSolutionTreeView && globalSolutionProvider) {
        logger.info("🔄 Using existing solution tree view...");
        await globalSolutionProvider.refresh();
        return { treeView: globalSolutionTreeView, provider: globalSolutionProvider };
    }

    // ✅ If the tree view already exists, just refresh its data
    if (existingTreeView && existingProvider) {
        logger.info("🔄 Refreshing existing solution tree...");
        await existingProvider.refresh();
        globalSolutionTreeView = existingTreeView;
        globalSolutionProvider = existingProvider;
        return { treeView: existingTreeView, provider: existingProvider };
    }

    // ✅ Create the solution tree provider
    const provider = new SolutionTreeDataProvider();

    try {
        // ✅ Create the tree view only if it doesn't exist
        const view = vscodeWindow.createTreeView('solutionView', {
            treeDataProvider: provider,
            showCollapseAll: true
        });

        // Register solution view commands ONLY ONCE
        if (context) {
            registerSolutionViewCommands(context, provider);
        }

        // Initial refresh to load data
        await provider.refresh();

        // Store global references
        globalSolutionTreeView = view;
        globalSolutionProvider = provider;

        logger.info("✅ Solution tree view successfully registered and populated.");
        
        return { treeView: view, provider };
    } catch (error) {
        logger.error("❌ Error registering solution tree view:", error);
        throw error;
    }
}

/**
 * Creates the structure view
 * @param context - Extension context
 * @param existingView - Existing structure view reference (optional)
 * @param existingProvider - Existing provider reference (optional)
 * @returns Object containing the structure view and provider
 */
export async function createStructureView(
    context: ExtensionContext,
    existingView?: TreeView<any>,
    existingProvider?: StructureViewProvider
): Promise<{ structureView: TreeView<any>; provider: StructureViewProvider }> {
    // If the structure view already exists, just refresh its data
    if (existingView && existingProvider) {
        logger.info("🔄 Refreshing existing structure view...");
        existingProvider.refresh();
        return { structureView: existingView, provider: existingProvider };
    }

    // Create the structure view provider
    const provider = new StructureViewProvider();

    try {
        // Create the tree view
        const view = vscodeWindow.createTreeView('clarionStructureView', {
            treeDataProvider: provider,
            showCollapseAll: true
        });

        // 🔥 Inject the TreeView back into the provider!
        provider.setTreeView(view);

        // Register the provider's event listeners
        provider.getDisposables().forEach(disposable => {
            context.subscriptions.push(disposable);
        });

        // Initialize the follow cursor context
        await commands.executeCommand('setContext', 'clarion.followCursorEnabled', provider.isFollowCursorEnabled());
        logger.info(`Initialized clarion.followCursorEnabled context to ${provider.isFollowCursorEnabled()}`);

        // Register structure view commands
        registerStructureViewCommands(context, provider);

        view.title = "Structure";
        view.message = "Current document structure";
        view.description = "Clarion";

        view.onDidChangeVisibility(async e => {
            await commands.executeCommand('setContext', 'clarionStructureViewVisible', e.visible);
            
            // Update the provider's visibility state so Follow Cursor only works when view is visible
            if (provider) {
                provider.setViewVisible(e.visible);
            }
            
            // If the view becomes visible, ensure the follow cursor context is set correctly
            if (e.visible && provider) {
                const isEnabled = provider.isFollowCursorEnabled();
                await commands.executeCommand('setContext', 'clarion.followCursorEnabled', isEnabled);
                logger.info(`Refreshed clarion.followCursorEnabled context to ${isEnabled}`);
            }
        });
        
        // Set the initial visibility context and trigger initial state if view is visible at startup
        await commands.executeCommand('setContext', 'clarionStructureViewVisible', true);
        
        // If view is visible at startup, explicitly set it as visible on the provider
        if (view.visible && provider) {
            provider.setViewVisible(true);
            logger.info('View was visible at startup, enabled follow cursor tracking');
        }

        logger.info("✅ Structure view successfully registered.");
        
        return { structureView: view, provider };
    } catch (error) {
        logger.error("❌ Error registering structure view:", error);
        throw error;
    }
}

/**
 * Creates the status view
 * @param context - Extension context
 * @returns Object containing the status view and provider
 */
export async function createStatusView(
    context: ExtensionContext
): Promise<{ statusView: TreeView<any>; provider: StatusViewProvider }> {
    // Always create a fresh provider
    const provider = new StatusViewProvider();
    const view = window.createTreeView('clarionStatusView', {
        treeDataProvider: provider
    });
    
    // Inject the treeView reference so provider can update title
    provider.setTreeView(view);
    
    // Set initial title
    provider.refresh();
    
    context.subscriptions.push(view);
    logger.info("✅ Status view created");
    
    // Refresh status view when workspace changes
    context.subscriptions.push(
        workspace.onDidChangeWorkspaceFolders(() => {
            provider?.refresh();
        })
    );
    
    // Refresh status view when workspace trust changes
    context.subscriptions.push(
        workspace.onDidGrantWorkspaceTrust(() => {
            provider?.refresh();
            logger.info("🔒 Workspace trust granted - refreshing status view");
        })
    );
    
    // Export refresh function for use elsewhere
    (global as any).refreshStatusView = () => {
        provider?.refresh();
    };
    
    return { statusView: view, provider };
}

/**
 * Creates the Procedures and Classes view (#911): each project's procedures and classes, fetched
 * from the server when the project is expanded. Call after createSolutionTreeView.
 */
export function createProjectContentsView(context: ExtensionContext): ProjectContentsViewProvider {
    if (globalProjectContentsProvider) return globalProjectContentsProvider;
    const provider = new ProjectContentsViewProvider();
    const view = vscodeWindow.createTreeView(PROJECT_CONTENTS_VIEW_ID, { treeDataProvider: provider, showCollapseAll: true });
    // #914: the row for the procedure or method the cursor is in, while the view is showing.
    const follower = new EditorFollower(provider.tree, {
        visible: () => view.visible,
        enabled: () => workspace.getConfiguration('clarion').get<boolean>('projectContents.followEditor', true),
        selected: () => view.selection[0],
        reveal: async node => {
            // Let a repaint of the project row finish before the editor walks down to the row.
            if (provider.repaintBeforeReveal(node)) await new Promise(resolve => setTimeout(resolve, 0));
            await view.reveal(node, { select: true, focus: false });
        }
    });
    // Clarion source on disk only: no project lists anything else, so nothing else is looked up.
    const follow = (editor = vscodeWindow.activeTextEditor) => {
        const document = editor?.document;
        const followed = document?.uri.scheme === 'file' && document.languageId === 'clarion';
        follower.moved(followed ? document.uri.fsPath : undefined, editor?.selection.active.line ?? 0);
    };
    context.subscriptions.push(
        provider,
        view,
        follower,
        vscodeWindow.onDidChangeActiveTextEditor(editor => follow(editor)),
        vscodeWindow.onDidChangeTextEditorSelection(event => {
            if (event.textEditor === vscodeWindow.activeTextEditor) follow(event.textEditor);
        }),
        view.onDidChangeVisibility(event => { if (event.visible) follow(); }),
        commands.registerCommand(OPEN_ENTRY_COMMAND, (filePath: string, line: number) => openEntry(filePath, line, {
            open: (file, at) => vscodeWindow.showTextDocument(Uri.file(file), { selection: new Range(at, 0, at, 0) }),
            showError: text => { void vscodeWindow.showErrorMessage(text); }
        })),
        { dispose: () => { globalProjectContentsProvider = undefined; } }
    );
    // The Solution View repaints whenever the solution it shows may have moved; this view starts
    // again only when the projects themselves differ.
    if (globalSolutionProvider) {
        context.subscriptions.push(globalSolutionProvider.onDidChangeTreeData(() => provider.solutionChanged()));
    }
    globalProjectContentsProvider = provider;
    return provider;
}

/** `clarion/projectContentsChanged` (#910): one project's list changed. */
export function projectContentsChanged(projectPath: string): void {
    globalProjectContentsProvider?.projectChanged(projectPath);
}

/** The Solution page follows the solution it shows (#792; it replaced the Actions pane, #794). */
export function refreshSolutionPage(): void {
    SolutionPanel.refresh();
}

export function setSolutionGraphStatus(status: GraphStatus): void {
    SolutionPanel.setGraphStatus(status);
}
