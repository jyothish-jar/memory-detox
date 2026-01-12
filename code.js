console.log("Memory Detox v5.6 (Bloat Detection Fix) Started");

figma.showUI(__html__, { width: 360, height: 600, themeColors: true });

const pages = figma.root.children.map(p => ({ id: p.id, name: p.name, current: p.id === figma.currentPage.id }));
figma.ui.postMessage({ type: 'load-pages', pages: pages });

// GLOBAL STATE
let currentScanId = 0; 
let totalMemoryScore = 0;
let lastFullReport = { images: [], ghosts: [], hidden: [], detached: [], nested: [] };

figma.ui.onmessage = async (msg) => {

  if (msg.type === 'cancel-scan') {
    currentScanId++; 
    figma.notify("Scan cancelled.");
    figma.ui.postMessage({ type: 'scan-cancelled' });
    return;
  }

  // --- 1. SCAN LOGIC ---
  if (msg.type === 'scan-bloat') {
    currentScanId++; 
    const thisRunId = currentScanId;
    const targetPageId = msg.pageId;
    
    lastFullReport = { images: [], ghosts: [], hidden: [], detached: [], nested: [] };
    totalMemoryScore = 0;

    figma.ui.postMessage({ type: 'progress', status: 'starting', label: 'Initializing...', percent: 0 });
    await yieldThread();

    try {
      if (!targetPageId || targetPageId === "Loading...") throw new Error("Please wait for pages to load.");

      if (targetPageId === 'ALL') {
        const allPages = figma.root.children;
        for (let i = 0; i < allPages.length; i++) {
          if (currentScanId !== thisRunId) return;
          const page = allPages[i];
          figma.ui.postMessage({ 
             type: 'progress', 
             label: `Scanning ${page.name} (${i + 1}/${allPages.length})`,
             percent: Math.round(((i) / allPages.length) * 100)
          });
          try { await loadPageWithTimeout(page, 4000); } 
          catch(e) { console.warn(`Skipped ${page.name}`); continue; }
          await yieldThread();
          await scanNodeIterative(page, lastFullReport, thisRunId);
        }
      } else {
        const page = await figma.getNodeByIdAsync(targetPageId);
        if (page) {
           if (page.id !== figma.currentPage.id) await figma.setCurrentPageAsync(page);
           figma.ui.postMessage({ type: 'progress', label: `Scanning ${page.name}...`, percent: 10 });
           await scanNodeIterative(page, lastFullReport, thisRunId);
        } else {
           throw new Error("Page not found.");
        }
      }
      
      if (currentScanId === thisRunId) {
          lastFullReport.images.sort((a, b) => b.bytes - a.bytes);
          lastFullReport.nested.sort((a, b) => b.count - a.count);
          
          const uiData = {
            images: lastFullReport.images.slice(0, 100),
            hidden: lastFullReport.hidden.slice(0, 100),
            ghosts: lastFullReport.ghosts.slice(0, 100),
            nested: lastFullReport.nested.slice(0, 100)
          };
          const counts = {
            images: lastFullReport.images.length,
            hidden: lastFullReport.hidden.length,
            ghosts: lastFullReport.ghosts.length,
            nested: lastFullReport.nested.length
          };
          
          figma.ui.postMessage({ 
            type: 'report', 
            data: uiData,    
            counts: counts,  
            memoryScore: (totalMemoryScore / 1024 / 1024).toFixed(1)
          });
      }
    } catch (err) {
      if (currentScanId === thisRunId) {
          console.error("Scan Error:", err);
          figma.notify(`Stopped: ${err.message}`); 
          figma.ui.postMessage({ type: 'scan-cancelled' });
      }
    }
  }

  // --- 2. SELECT ---
  if (msg.type === 'select-node') {
    try {
      const node = await figma.getNodeByIdAsync(msg.id);
      if (node) {
        const nodePage = getParentPage(node);
        if (nodePage && nodePage.id !== figma.currentPage.id) await figma.setCurrentPageAsync(nodePage);
        figma.currentPage.selection = [node];
        figma.viewport.scrollAndZoomIntoView([node]);
      } else {
        figma.notify("Layer not found.");
      }
    } catch(e) {}
  }

  // --- 3. DELETE ---
  if (msg.type === 'delete-nodes') {
    let idsToDelete = msg.ids;
    if (msg.deleteCategory) {
       const category = msg.deleteCategory; 
       if (lastFullReport[category]) {
          idsToDelete = lastFullReport[category].map(item => item.id);
          lastFullReport[category] = [];
       }
    }
    let count = 0;
    const batchSize = 1000;
    if (idsToDelete.length > 500) figma.notify(`Deleting ${idsToDelete.length} layers...`);
    for (let i = 0; i < idsToDelete.length; i += batchSize) {
       const batch = idsToDelete.slice(i, i + batchSize);
       for (const id of batch) {
          try {
            const node = await figma.getNodeByIdAsync(id);
            if (node) { node.remove(); count++; }
          } catch(e) {}
       }
       await yieldThread();
    }
    figma.notify(`🗑️ Cleaned ${count} layers!`);
    if (msg.deleteCategory) figma.ui.postMessage({ type: 'refresh-counts', category: msg.deleteCategory });
  }

  // --- 4. OPTIMIZE (SMART BAKING) ---
  if (msg.type === 'optimize-image') {
    let status = "error"; 
    try {
      const node = await figma.getNodeByIdAsync(msg.id);
      if (node) {
        figma.notify("Baking visuals to memory...");
        
        let format = 'PNG';
        if (node.opacity === 1 && node.visible) {
           const hasTransparentFills = Array.isArray(node.fills) && node.fills.some(f => f.opacity < 1);
           if (!hasTransparentFills) format = 'JPG';
        }

        // --- NEW: Calculate Needed Scale based on Visual Size ---
        let scale = 2; // Default to Retina (2x)
        const maxDimension = Math.max(node.width, node.height);

        // If visual size is already large (>2000), 1.5x is plenty
        if (maxDimension > 2000) scale = 1.5;
        // If visual size is massive (>3000), 1x is fine
        if (maxDimension > 3000) scale = 1; 

        // Hard Safety Cap (Figma limit is 4096px usually)
        if (maxDimension * scale > 4000) {
            scale = 4000 / maxDimension;
        }

        try {
           const newBytes = await node.exportAsync({ 
              format: format, 
              constraint: { type: 'SCALE', value: scale }, 
              quality: 0.75 
           });
           
           if (newBytes) {
              const newImage = figma.createImage(newBytes);
              const safeFills = JSON.parse(JSON.stringify(node.fills)).map(f => {
                if(f.type === 'IMAGE') return Object.assign({}, f, { imageHash: newImage.hash, scaleMode: 'FILL' });
                return f;
              });
              node.fills = safeFills;
              status = "success";
              figma.notify(`Optimized! (Baked @ ${Math.round(scale*100)/100}x)`);
           }
        } catch(e) {
           figma.notify("Failed: Layer locked or protected.");
        }
      }
    } catch (e) { 
      figma.notify("Layer is locked.");
    }
    figma.ui.postMessage({ type: 'optimization-done', id: msg.id, status: status });
  }
};

// --- CORE ENGINE ---

async function scanNodeIterative(rootNode, report, runId) {
  const stack = [{ node: rootNode, depth: 0, pageName: rootNode.name }];
  let chunkStartTime = Date.now();

  while (stack.length > 0) {
    if (currentScanId !== runId) return;
    const { node, depth, pageName } = stack.pop();

    if (node.type !== 'PAGE') {
      try { await checkNode(node, report, pageName, depth); } catch (e) {}
    }

    try {
      if ('children' in node) {
        for (const child of node.children) {
          stack.push({ node: child, depth: depth + 1, pageName: pageName });
        }
      }
    } catch (e) {}

    if (Date.now() - chunkStartTime > 12) {
       await yieldThread();
       chunkStartTime = Date.now();
    }
  }
}

async function checkNode(node, data, pageName, depth) {
    // 1. NESTED
    if (node.type === "INSTANCE" || node.type === "FRAME" || node.type === "GROUP") {
        if (depth > 8) {
             data.nested.push({ id: node.id, name: node.name, page: pageName, reason: `Deep Nesting (Level ${depth})`, count: depth });
        }
    }
    
    // 2. IMAGES (FIXED DETECTION)
    if ('fills' in node && Array.isArray(node.fills)) {
       const imageFill = node.fills.find(f => f.type === 'IMAGE' && f.imageHash);
       if (imageFill) {
         try {
           // We do NOT use layer size filters anymore. We verify source.
           const image = figma.getImageByHash(imageFill.imageHash);
           if (image) {
               const size = await image.getSizeAsync();
               const sourceBytes = size.width * size.height * 4;
               
               // Calculate Visual vs Source
               const visualBytes = (node.width || 1) * (node.height || 1) * 4;
               
               // Is it Bloated? (Source is 4x larger than Layer)
               // e.g. 4000x6000 Source vs 300x450 Layer
               const isBloated = sourceBytes > (visualBytes * 4); 

               // Thresholds:
               // 1. Absolute Giant: > 5MB
               // 2. Bloated & Significant: > 2MB and much larger than needed
               // 3. Hidden & Heavy: > 1MB and hidden
               
               let shouldFlag = false;
               if (sourceBytes > 5000000) shouldFlag = true;
               if (isBloated && sourceBytes > 2000000) shouldFlag = true;
               if (!node.visible && sourceBytes > 1000000) shouldFlag = true;

               if (shouldFlag) {
                  const mb = (sourceBytes / 1000000).toFixed(1);
                  totalMemoryScore += sourceBytes;
                  
                  // Label logic
                  let reason = "Heavy Source";
                  if (isBloated) reason = "Oversized (Needs Baking)";
                  if (!node.visible) reason = "Hidden Image";

                  data.images.push({ 
                    id: node.id, name: node.name, page: pageName, 
                    reason: reason,
                    memory: mb, bytes: sourceBytes 
                  });
               }
           }
         } catch(e) {}
       }
    }

    // 3. GHOSTS
    if ('opacity' in node && node.opacity === 0 && node.visible === true) {
      data.ghosts.push({ id: node.id, name: node.name, page: pageName, reason: "0% Opacity" });
    }
    // 4. HIDDEN
    if ('visible' in node && node.visible === false && node.parent.type !== "PAGE") {
       let hasImage = false;
       if ('fills' in node && Array.isArray(node.fills)) hasImage = node.fills.some(f => f.type === 'IMAGE');
       if(!hasImage) {
          data.hidden.push({ id: node.id, name: node.name, page: pageName, reason: "Hidden Layer" });
       }
    }
}

function getParentPage(node) {
  try {
    while (node && node.type !== 'PAGE') { node = node.parent; }
    return node;
  } catch(e) { return null; }
}

function loadPageWithTimeout(page, ms) {
  return Promise.race([
    page.loadAsync(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
  ]);
}

function yieldThread() {
  return new Promise(resolve => setTimeout(resolve, 0));
}