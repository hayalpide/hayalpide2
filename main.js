{
"name": "hayal-pide-kupon",
"version": "1.1.0",
"description": "Hayal Pide 200 TL Kupon Fişi Yazdırıcı ve Trendyol Otomatik Baskı",
"main": "main.js",
"scripts": {
"start": "electron .",
"build": "electron-builder --win --publish never"
},
"build": {
"appId": "com.hayalpide.kupon",
"productName": "Hayal Pide Kupon",
"files": [
"index.html",
"main.js",
"preload.js",
"package.json"
],
"win": {
"target": [
"nsis",
"portable"
]
},
"nsis": {
"oneClick": false,
"allowToChangeInstallationDirectory": true,
"createDesktopShortcut": true,
"createStartMenuShortcut": true
}
},
"devDependencies": {
"electron": "^33.2.0",
"electron-builder": "^25.1.8"
}
}