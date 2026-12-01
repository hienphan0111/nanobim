#!/usr/bin/env python3
"""Validate document references/traceability and full Draft2020-12/OpenAPI3.1 schemas.
Requires jsonschema, PyYAML, openapi-spec-validator. Never executes product/Revit tests.
"""
from pathlib import Path
import json,csv,re,hashlib,sys,warnings,zipfile
from unique_yaml import load_contract_yaml
warnings.filterwarnings('ignore',category=DeprecationWarning)
from jsonschema import Draft202012Validator,FormatChecker,RefResolver  # shortcut: RefResolver deprecated, fine on jsonschema 4.x pin; switch to referencing.Registry at jsonschema 5
import rfc3986_validator  # noqa: F401 -- makes FormatChecker enforce format: uri
from openapi_spec_validator import validate as validate_openapi
warnings.filterwarnings('ignore',category=DeprecationWarning)
R=Path(__file__).resolve().parents[1];P=R/'planning';C=R/'contracts';checks=[]
def j(p):return json.loads(p.read_text(encoding='utf-8'))
def csvread(p):return list(csv.DictReader(p.open(encoding='utf-8-sig')))
def ck(n,v,d=''):checks.append(dict(name=n,passed=bool(v),detail=d))
def refs(x):
 if isinstance(x,dict):
  if '$ref'in x:yield x['$ref']
  for v in x.values():yield from refs(v)
 elif isinstance(x,list):
  for v in x:yield from refs(v)
rs=j(P/'requirements.json');ts=j(P/'wbs.json');tests=j(P/'test-cases.json');tr=csvread(P/'traceability.csv');legacy=csvread(P/'legacy-map.csv');ri={x['id']:x for x in rs};ti={x['taskId']:x for x in ts};ci={x['testId']:x for x in tests};ph=['P0','P1','P2','P3','P4','P5','P6','P7','W1','E1']
ck('unique counts',len(ri)==110 and len(ti)==404 and len(ci)==247)
ck('report phase and dependency',ri['R2-REVIEW-04']['phase']=='P5' and all(ti['W2-REVIEW-04-'+s]['phase']=='P5' for s in 'CIV') and 'W2-DESIGN-04-V' in ti['W2-REVIEW-04-C']['dependencies'] and all(ci['TC2-REVIEW-04-'+s]['phase']=='P5' for s in 'PN'))
ck('P2 static document only',ri['R2-DOC-05']['phase']=='P2' and 'calcRunId' in ri['R2-DOC-05']['must'] and 'null' in ri['R2-DOC-05']['positive'])
ck('110 traceability rows',len(tr)==110 and {x['requirementId'] for x in tr}==set(ri) and all(set(x['taskIds'].split(';'))<=set(ti) and set(x['testIds'].split(';'))<=set(ci) for x in tr))
ck('75 legacy mappings',len(legacy)==75 and all(set(x['newRequirementIds'].split(';'))<=set(ri) for x in legacy))
bad=[];future=[];adj={}
for t in ts:
 ds=[d for d in t['dependencies'].split(';') if d];adj[t['taskId']]=ds
 for d in ds:
  if d not in ti:bad.append((t['taskId'],d))
  elif ph.index(ti[d]['phase'])>ph.index(t['phase']):future.append((t['taskId'],d))
 if t['requirementId'] and t['requirementId'] not in ri:bad.append(t['taskId'])
 if not set(t['testIds'].split(';'))<=set(ci):bad.append('test refs '+t['taskId'])
seen=set();stack=set();cy=[]
def dfs(n):
 if n in stack:cy.append(n);return
 if n in seen:return
 stack.add(n)
 for d in adj.get(n,[]):dfs(d)
 stack.remove(n);seen.add(n)
for t in ti:dfs(t)
ck('task/test refs valid',not bad,str(bad));ck('phase-monotonic dependencies',not future,str(future));ck('DAG acyclic',not cy,str(cy))
for suffix in ['C','V']:
 group=[t for t in ts if t['taskId'].endswith('-'+suffix)]
 ck('110 distinct acceptances '+suffix,len(group)==110 and len({x['acceptance'] for x in group})==110 and all(x['contractName'] and x['fixtureId'] in x['acceptance'] for x in group))
ck('bounded ROM and honest states',all(0<t['estimateLowDays']<=t['estimateHighDays']<=5 for t in ts) and all(t['status']=='NOT_STARTED' for t in ts) and all(t['status']=='NOT_RUN' for t in tests))
ck('owner/reviewer correction',ti['W2-CORE-02-V']['owner']=='TL+SME+QA' and ti['W2-SETTINGS-06-V']['owner']=='PO+TL+SME' and not any('QA+QA' in t['owner'] for t in ts) and all(t['reviewer'] for t in ts))
sme=[t for t in ts if t['owner']=='SME'];ck('17 separately estimated SME tasks',len(sme)==17 and all(t['estimateLowDays']>0 for t in sme))
mi=csvread(P/'task-migration.csv');ck('9 parents replaced by45 subtasks',len(mi)==9 and sum(len(m['newTaskIds'].split(';')) for m in mi)==45 and all(m['oldTaskId'] not in ti and set(m['newTaskIds'].split(';'))<=set(ti) for m in mi))
sc=j(P/'work-contracts.json');target=[t for t in tests if t['testId'].startswith('TC2-') and (t['phase'] in ['P0','P1','P2'] or t['requirementIds'].startswith('R2-WRITE-'))]
ck('early/write tests have explicit inputs numbered steps',all(t['fixtureId'] and t['inputData'] and all(k in t['steps'] for k in ['1.','2.','3.']) and ri[t['requirementIds']]['must'] not in t['steps'] for t in target),str(len(target))+' targeted test designs')
# JSON/CSV agreement, schema targets and generated chapter gates.
for name in ['wbs','test-cases']:
 js=j(P/(name+'.json'));cs=csvread(P/(name+'.csv'));ck(name+' JSON CSV consistency',len(js)==len(cs) and all({k:str(v) for k,v in a.items()}==b for a,b in zip(js,cs)))
# Check source YAML too: ordinary safe_load would erase duplicate path/method keys.
for source in ['openapi.yaml','local-openapi.yaml']:
 load_contract_yaml((C/source).read_text(encoding='utf-8'))
api=load_contract_yaml((C/'openapi.bundled.yaml').read_text(encoding='utf-8'));loc=load_contract_yaml((C/'local-openapi.bundled.yaml').read_text(encoding='utf-8'));opmap={}
apierr=[]
for name,a in [('shared',api),('local',loc)]:
 try:validate_openapi(a)
 except Exception as e:apierr.append(name+': '+str(e)[:1000])
 for path,pi in a['paths'].items():
  for method,op in pi.items():opmap.setdefault(op['operationId'],[]).append((name,path,method,op))
ck('OpenAPI3.1 bundled validation',not apierr,str(apierr))
cat=csvread(C/'operation-catalog.csv');prior=[x for x in cat if x['phase'] in ['P1','P2','P3']];err=[]
for row in prior:
 if row['contractStatus']!='SCHEMA_BASELINE' or row['operationId'] not in opmap:err.append(row['operationId']);continue
 if not any(path==row['path'] and method.upper()==row['method'] for _,path,method,_ in opmap[row['operationId']]):err.append('route '+row['operationId'])
ck('all75 P1-P3 APIs complete',len(prior)==75 and not err,str(err));ck('catalog97 unique operations',len(cat)==97 and len({x['operationId'] for x in cat})==97)
# method+path is unique within one boundary (shared openapi vs local-openapi); the same pair may appear once per boundary (POST /projects/{projectId}/viewpoints).
def dupes(pairs):
 seen=set();d=[]
 for b,m,pa in pairs:
  if (b,m,pa) in seen:d.append((b,m,pa))
  seen.add((b,m,pa))
 return d
routes=[(name,method,path) for ops in opmap.values() for name,path,method,_ in ops]
ck('method+path unique per boundary',not dupes(routes),str(dupes(routes)))
ck('bundled refs internal only',all(ref.startswith('#/') for x in [api,loc] for ref in refs(x)))
errors=[];examples=j(C/'examples/index.json')
for p in (C/'schemas').glob('*.json'):
 try:Draft202012Validator.check_schema(j(p))
 except Exception as e:errors.append(p.name+': '+str(e))
for ex in examples:
 p=(C/'examples'/ex['schema'].split('#')[0]).resolve();s=j(p)
 frag=ex['schema'].partition('#')[2]
 if frag:s={'$schema':s['$schema'],'$ref':'#'+frag,'$defs':s.get('$defs',{})}
 try:Draft202012Validator(s,resolver=RefResolver(p.as_uri(),s),format_checker=FormatChecker()).validate(j(C/'examples'/ex['example']))
 except Exception as e:
  if ex.get('expect')!='invalid':errors.append(ex['example']+': '+str(e)[:500])
 else:
  if ex.get('expect')=='invalid':errors.append(ex['example']+': expected-invalid example was accepted')
ck('133 Draft2020-12 schemas and219 examples (28 expected-invalid rejected)',len(list((C/'schemas').glob('*.json')))==133 and len(examples)==219 and sum(x.get('expect')=='invalid' for x in examples)==28 and not errors,str(errors))
ck('raw MCP refs resolve after unzip',all((C/ref.split('#')[0]).resolve().exists() for ref in refs(j(C/'mcp-tools.json'))))
mcp=j(C/'mcp-tools.bundled.json');merrs=[]
for t in mcp['tools']:
 for k in ['inputSchema','outputSchema']:
  try:Draft202012Validator.check_schema(t[k])
  except Exception as e:merrs.append(str(e))
ck('MCP bundle has no external schema refs',not list(refs(mcp)) and not merrs,str(merrs))
# Negative shape cases validate validator behavior, not product business rules.
neg=[('open-document-list',{'deviceId':'bad'}),('open-document-list',{'extra':1}),('addin-channel-documents',{'documents':[{'documentKey':'k','identityKind':'CLOUD','displayName':'n','epoch':0,'active':True}]*65}),('addin-channel-documents',{'extra':1}),('addin-channel-hello',{'sessionId':None}),('addin-channel-hello',{'extra':1}),('addin-channel-hello',{'revitMajor':2019}),('addin-channel-hello',{'adapterBuildHash':'A'*64}),('addin-channel-hello',{'adapterContractVersion':'2.0'}),('addin-channel-hello',{'processId':0}),('addin-channel-hello',{'revitBuild':''}),('agent-channel-request',{'method':'Hello'}),('agent-device-credential-set',{'token':''}),('agent-device-credential-set',{'extra':1}),('agent-device-credential-clear',{'x':1}),('agent-project-bindings',{'extra':1}),('agent-project-bindings',{'bindings':[{'bindingId':'00000000-0000-4000-8000-0000000000b1','identityKind':'CENTRAL','documentKey':'k'}]*1001}),('agent-project-bindings',{'bindings':[{'bindingId':'00000000-0000-4000-8000-0000000000b1','identityKind':'CENTRAL','documentKey':''}]}),('agent-project-bindings',{'bindings':[{'bindingId':'00000000-0000-4000-8000-0000000000b1','identityKind':'CENTRAL','documentKey':'k'*513}]}),('agent-project-bindings',{'bindings':[{'bindingId':'00000000-0000-4000-8000-0000000000b1','identityKind':'NAME_ONLY','documentKey':'k'}]}),('agent-project-bindings',{'bindings':[{'bindingId':'not-a-uuid','identityKind':'CENTRAL','documentKey':'k'}]}),('addin-channel-work',{'extra':1}),('addin-channel-work',{'work':{'kind':'x'}}),('addin-channel-work',{'work':{'kind':'viewpoint.render'}}),('addin-channel-capture-result',{'extra':1}),('addin-channel-capture-result',{'fileName':None}),('addin-channel-capture-result',{'failureCode':'STALE'}),('addin-channel-capture-result',{'failureCode':'UNKNOWN'}),('addin-channel-capture-result',{'elementUniqueIds':['e']*1001}),('addin-channel-work',{'work':{'workId':'00000000-0000-4000-8000-0000000000f1','kind':'viewpoint.focus','documentKey':'k','epoch':1,'viewUniqueId':'','elementUniqueIds':[],'hasCamera':False}}),('addin-channel-work',{'work':{'workId':'00000000-0000-4000-8000-0000000000f1','kind':'viewpoint.focus','documentKey':'k','epoch':1,'viewUniqueId':'v','elementUniqueIds':[]}}),('addin-channel-work',{'work':{'workId':'00000000-0000-4000-8000-0000000000f1','kind':'viewpoint.focus','documentKey':'k','epoch':1,'viewUniqueId':'v','elementUniqueIds':['e']*1001,'hasCamera':False}}),('addin-channel-focus-result',{'extra':1}),('addin-channel-focus-result',{'failureCode':'STALE'}),('addin-channel-focus-result',{'status':'FAILED'}),('addin-channel-focus-result',{'status':'FAILED','failureCode':'UNKNOWN'}),('addin-channel-focus-result',{'warnings':['CAMERA_NOT_RESTORED','CAMERA_NOT_RESTORED']}),('addin-channel-focus-result',{'warnings':['OTHER']}),('addin-channel-focus-result',{'selectedUniqueIds':['e']*1001}),('addin-channel-focus-result',{'missingElementCount':-1}),('addin-channel-focus-result',{'actualViewUniqueId':''}),('agent-focus-target',{'extra':1}),('agent-focus-target',{'projectId':'not-a-uuid'}),('agent-focus-target',{'idempotencyKey':'not-a-uuid'}),('agent-focus-target',{'target':None}),('viewpoint-create',{'sourceKind':'MANUAL_UPLOAD'}),('viewpoint-create',{'id':'00000000-0000-4000-8000-000000000005'}),('viewpoint-create',{'extra':1}),('viewpoint-create',{'imageSha256':'A'*64}),('viewpoint-create',{'imageSha256':'a'*63}),('viewpoint-create',{'imageRevisionId':'not-a-uuid'}),('viewpoint-create',{'capturedAt':'yesterday'}),('viewpoint-create',{'target':{'viewUniqueId':'v','elementUniqueIds':[]}}),('viewpoint-create',{'target':{'context':j(C/'examples/viewpoint.json')['target']['context'],'viewUniqueId':'','elementUniqueIds':[]}}),('issue',{'viewpointId':'not-a-uuid'}),('viewpoint-image',{'mediaType':'image/jpeg'}),('viewpoint-image',{'byteLength':8388609}),('viewpoint-image',{'extra':1}),('viewpoint-image',{'imageUrl':'https://example.invalid/x.png'}),('viewpoint-image',{'imageUrl':'app://mach-bim/__viewpoint-image/NOT-A-UUID'}),('viewpoint-image',{'dataBase64':'AAAA'}),('agent-viewpoint-image-chunk',{'dataBase64':'A'*699053}),('agent-viewpoint-image-chunk',{'extra':1}),('agent-viewpoint-image-read',{'offset':-1}),('agent-viewpoint-image-read',{'extra':1}),('addin-channel-snapshot-chunk',{'extra':1}),('addin-channel-snapshot-chunk',{'seq':-1}),('issue-create',{'title':''}),('issue-create',{'severity':'X'}),('project-create',{'code':''}),('model-bind',{'identityKind':'NAME_ONLY'}),('upload-intent',{'sizeBytes':-1}),('upload-finalize',{'sha256':'bad'}),('membership-update',{'changes':[]}),('document-create',{'calcRunId':'bad-id'}),('page-manifest',{'pages':[{'pageIndex':0}]}),('focus-result',{'state':'ACCEPTED'}),('change-set',{'elementCount':501}),('operation-receipt-v1',{'SchemaVersion':2}),('geometry-estimate',{'solidCount':-1}),('context-result',{'adapterBuildHash':'bad'}),('desktop-bootstrap',{'agentBuildHash':None}),('desktop-bootstrap',{'agentBuildHash':'A'*64}),('desktop-bootstrap',{'agentBuildHash':'a'*63}),('desktop-bootstrap',{'agentBuildHash':7}),('model-snapshot-create',{'state':'READING'}),('model-snapshot-create',{'elementCount':10001}),('model-snapshot-create',{'pageCount':0}),('model-snapshot-create',{'fields':[]}),('model-snapshot-create',{'extra':1}),('model-snapshot-page-put',{'elements':[{'uniqueId':'u','documentKey':'k','linkInstancePath':[],'parameters':[]}]*201}),('model-snapshot',{'state':'STALE'}),('model-snapshot',{'contentSha256':'A'*64})];accepted=[]
for n,patch in neg:
 p=C/'schemas'/(n+'.json');s=j(p);x=j(C/'examples'/(n+'.json'));x.update(patch);[x.pop(k) for k,v in patch.items() if v is None]
 try:Draft202012Validator(s,resolver=RefResolver(p.as_uri(),s),format_checker=FormatChecker()).validate(x);accepted.append(n)
 except Exception:pass
ck(f'{len(neg)} malformed payloads rejected',not accepted,str(accepted))
rv=j(C/'schemas/ruleset-version.json');rb=j(C/'examples/ruleset-version.baseline.json');rbad=[{**rb,'rules':[{**rb['rules'][0],'check':{'kind':'UNKNOWN','field':'builtin:A'}}]},{**rb,'rules':[{**rb['rules'][0],'extra':1}]},{**rb,'source':'USER'},{**rb,'rules':[]}]
ck('ruleset-version baseline accepted and 4 malformed rulesets rejected',Draft202012Validator(rv,resolver=RefResolver((C/'schemas/ruleset-version.json').as_uri(),rv),format_checker=FormatChecker()).is_valid(rb) and not any(Draft202012Validator(rv,resolver=RefResolver((C/'schemas/ruleset-version.json').as_uri(),rv),format_checker=FormatChecker()).is_valid(x) for x in rbad))
docs=list((R/'docs').glob('*.md'));missing=[]
for p in docs:
 for link in re.findall(r'!?\[[^\]]*\]\(([^)]+)\)',p.read_text(encoding='utf-8')):
  if not re.match(r'^[a-z]+:',link) and not (p.parent/link.split('#')[0]).exists():missing.append(p.name+':'+link)
ck('24 chapters internal references',len(docs)==24 and not missing,str(missing))
ch19=next((R/'docs').glob('19_*')).read_text(encoding='utf-8')
ck('chapter19 requirement phases',all(r['id'] in ch19 and re.search(re.escape(r['id'])+r'.*?Gate '+r['phase'],ch19,re.S) for r in rs))
manifest=j(R/'source-manifest.json');ck('UI reference unchanged',hashlib.sha256((R/'reference/baseline-ui.html').read_bytes()).hexdigest()==manifest[0]['sha256'])
ck('receipt/worksharing/version/geometry specified',all(term in next((R/'docs').glob('06_*')).read_text(encoding='utf-8') for term in ['6b9c4ef0-7a31-4a6e-9df5-2c70b381d946','1.000','2MiB','OwnedByOtherUser','UpdatedInCentral','RESTART_REVIT_REQUIRED']) and 'GEOMETRY_ESTIMATE_REQUIRED' in next((R/'docs').glob('09_*')).read_text(encoding='utf-8'))
# Electron migration and durable backend boundary design checks.
bridge=j(C/'desktop-bridge.json');bundle=j(C/'desktop-bridge.bundled.json');entries=bridge['entries'];methods={x['method'] for x in entries}
ck('97 unique bridge methods,81 API bindings,15 native,1 bridge-only local',len(entries)==len(methods)==97 and sum(x['target']!='desktop' and x['operationId'] is not None for x in entries)==81 and sum(x['target']=='local' and x['operationId'] is None for x in entries)==1 and sum(x['target']=='desktop' for x in entries)==15)
CSV_ONLY_OPS={'exportIssues'}  # text/csv response: reached only through the desktop-native assets.exportIssues (save dialog), no shared.* JSON entry
ck('API to desktop bridge bijection',len({(x['target'],x['operationId']) for x in entries if x['target']!='desktop' and x['operationId'] is not None})==81 and all(any(e['target']==target and e['operationId']==opid and e['route']==method.upper()+' '+path for e in entries) for opid,items in opmap.items() if opid not in CSV_ONLY_OPS for target,path,method,op in items))
ck('bundled bridge refs resolved',not list(refs(bundle)))
for entry in bundle['entries']:
 for key in ['payloadSchema','resultSchema']:Draft202012Validator.check_schema(entry[key])
reqschema=j(C/'schemas/desktop-command.json');resultschema=j(C/'schemas/desktop-result.json')
errbr=[x for x in resultschema['oneOf'] if x['properties']['ok']['const'] is False]
envmiss=[]
for e in entries:
 m=e['method'];nc=sum(x['properties']['method'].get('const')==m for x in reqschema['oneOf']);ns=sum(x['properties']['method'].get('const')==m and x['properties']['ok']['const'] is True for x in resultschema['oneOf'])
 if nc!=1:envmiss.append(m+': '+str(nc)+' command branches')
 if ns!=1:envmiss.append(m+': '+str(ns)+' success branches')
 if not any(m in x['properties']['method']['enum'] for x in errbr):envmiss.append(m+': not in error branch method enum')
ck('every desktop-bridge entry has one command branch, one success branch and an error-branch method',len(errbr)==1 and not envmiss,str(envmiss))
ck('IPC request/result session-bound',all('rendererSessionId' in x['required'] for x in reqschema['oneOf']+resultschema['oneOf']))
sharedok={e['method'] for e in entries if e['target']=='shared'}
etagbr=[(x['properties']['method']['const'],'etag' in x['properties'] and x['properties']['etag']=={'type':'string','minLength':1,'maxLength':1024} and 'etag' not in x['required']) for x in resultschema['oneOf'] if x['properties']['ok']['const'] is True]
ck('shared success frames allow optional etag; native do not',all(ok for m,ok in etagbr if m in sharedok) and any(m in sharedok for m,ok in etagbr) and not any('etag' in x['properties'] for x in resultschema['oneOf'] if x['properties']['ok']['const'] is not True or x['properties']['method']['const'] not in sharedok))
ck('native auth available for P1 foundation',all(e['phase']=='P1' for e in entries if e['method'] in ['auth.signIn','auth.signOut']))
negipc=[dict(method='shell.exec'),dict(payload={'arbitraryUrl':'file:///secrets'}),dict(timeoutMs=60001),dict(rendererSessionId='not-a-uuid'),dict(bridgeVersion=2)]
ipcaccepted=[]
for patch in negipc:
 x=j(C/'examples/desktop-command.json');x.update(patch)
 try:Draft202012Validator(reqschema,resolver=RefResolver((C/'schemas/desktop-command.json').as_uri(),reqschema),format_checker=FormatChecker()).validate(x);ipcaccepted.append(patch)
 except Exception:pass
ck('IPC malformed shapes rejected',not ipcaccepted,str(ipcaccepted))
scopes={'DESKTOP_BACKEND_REVIT','DEFERRED_WEB','OPTIONAL_EXTENSION'}
ck('scope field consistent for all rows',all(x['deliveryScope'] in scopes for x in rs+ts+tests) and all(t['deliveryScope']==('DEFERRED_WEB' if t['phase']=='W1' else 'OPTIONAL_EXTENSION' if t['phase']=='E1' else 'DESKTOP_BACKEND_REVIT') for t in ts))
ck('desktop does not depend on deferred web/extensions',all(ti[d]['phase'] not in ['W1','E1'] for t in ts if t['phase'].startswith('P') for d in adj[t['taskId']]))
ck('scope counts384/7/13',sum(x['deliveryScope']=='DESKTOP_BACKEND_REVIT' for x in ts)==384 and sum(x['deliveryScope']=='DEFERRED_WEB' for x in ts)==7 and sum(x['deliveryScope']=='OPTIONAL_EXTENSION' for x in ts)==13)
ck('110 requirements each positive and negative test',all({'TC2-'+r['id'][3:]+'-P','TC2-'+r['id'][3:]+'-N'}<=set(ci) for r in rs))
ck('Revit wire2.1 preserved',j(C/'examples/context-result.json')['contractVersion']=='2.1' and j(C/'examples/desktop-release-manifest.json')['revitWireVersion']=='2.1')
ck('10 Mermaid sources and10 SVG renderings',len(list((R/'diagrams').glob('*.mmd')))==10 and len(list((R/'diagrams').glob('*.svg')))==10)
ck('accepted stack across key chapters',all(term in next((R/'docs').glob('03_*')).read_text(encoding='utf-8') for term in ['Electron','FastAPI','C#','W1']) and all(term in next((R/'docs').glob('22_*')).read_text(encoding='utf-8') for term in ['contextIsolation','nodeIntegration','sandbox','rendererSessionId']) and all(term in next((R/'docs').glob('23_*')).read_text(encoding='utf-8') for term in ['fencing','outbox','Python']))
res={'version':'2.2','passed':all(x['passed'] for x in checks),'scope':'Document consistency + schema validation; product/Revit/AI tests remain NOT_RUN','counts':{'requirements':110,'tasks':404,'testDesigns':247,'priorityApis':len(prior),'schemas':len(list((C/'schemas').glob('*.json'))),'desktopMethods':len(entries)},'checks':checks}
(R/'validation/report.json').write_text(json.dumps(res,ensure_ascii=False,indent=2),encoding='utf-8',newline='\n');(R/'validation/report.md').write_text('# Kiểm tra v2.2\n\n'+('PASS' if res['passed'] else 'FAIL')+' — consistency/schema only; không nghiệm thu phần mềm.\n\n| Check | Result | Details |\n|---|---|---|\n'+'\n'.join('| '+x['name']+' | '+('PASS' if x['passed'] else 'FAIL')+' | '+x['detail'].replace('|','/').replace('\n',' ')+' |' for x in checks),encoding='utf-8',newline='\n')
print(json.dumps(res,ensure_ascii=False,indent=2));sys.exit(0 if res['passed'] else 1)
