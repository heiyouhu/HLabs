import { resourceSnapshot } from './resource-snapshot';
import { app, dialog, Menu, type MenuItemConstructorOptions } from 'electron';

export interface MenuContext {
  isDev: boolean;
  restartServer: () => void;
  openLogs: () => void;
  openData: () => void;
}

/** macOS-first application menu; roles cover the standard edit/window keys. */
export function buildAppMenu(context: MenuContext): void {
  const isMac = process.platform === 'darwin';

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: app.name,
          submenu: [
            { role: 'about', label: `关于 ${app.name}` },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: `隐藏 ${app.name}` },
            { role: 'hideOthers', label: '隐藏其他' },
            { role: 'unhide', label: '全部显示' },
            { type: 'separator' },
            { role: 'quit', label: `退出 ${app.name}` },
          ],
        },
      ]
    : [];

  const template: MenuItemConstructorOptions[] = [
    ...appMenu,
    {
      label: '文件',
      submenu: [
        ...(isMac
          ? ([{ role: 'close', label: '关闭窗口' }] as MenuItemConstructorOptions[])
          : ([{ role: 'quit', label: '退出' }] as MenuItemConstructorOptions[])),
        { type: 'separator' },
        {
          label: '重启本地服务',
          accelerator: 'CmdOrCtrl+Alt+R',
          click: () => context.restartServer(),
        },
        { label: '打开日志文件夹', click: () => context.openLogs() },
        { label: '打开数据目录', click: () => context.openData() },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete', label: '删除' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        ...(context.isDev
          ? ([
              { role: 'forceReload', label: '强制重新加载' },
              { role: 'toggleDevTools', label: '开发者工具' },
            ] as MenuItemConstructorOptions[])
          : []),
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac
          ? ([
              { type: 'separator' },
              { role: 'front', label: '前置全部窗口' },
            ] as MenuItemConstructorOptions[])
          : ([{ role: 'close', label: '关闭' }] as MenuItemConstructorOptions[])),
      ],
    },
    {
      role: 'help',
      label: '帮助',
      submenu: [
        ...(isMac
          ? [
              {
                label: '查看资源占用…',
                click: async () => {
                  const detail = await resourceSnapshot().catch(
                    () => '无法读取进程信息，请稍后重试。'
                  );
                  await dialog.showMessageBox({
                    type: 'info',
                    message: 'HLabs 资源占用',
                    detail,
                    buttons: ['关闭'],
                  });
                },
              },
            ]
          : []),
        { label: '打开日志文件夹', click: () => context.openLogs() },
        { label: '打开数据目录', click: () => context.openData() },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
