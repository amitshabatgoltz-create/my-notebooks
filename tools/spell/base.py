import re,collections,wordfreq
import os
# התיקייה של החבילה dictionary-he (npm pack dictionary-he)
P=os.path.join(os.environ['HSPELL'],'')
pre=collections.defaultdict(set)
for l in open(P+'index.aff',encoding='utf-8'):
    a=l.split()
    if len(a)==5 and a[0]=='PFX' and a[2]=='0' and a[4] in('.','[^ו]') and '"' not in a[3]: pre[a[1]].add(a[3])
D={}
for l in open(P+'index.dic',encoding='utf-8').read().split('\n')[1:]:
    if '/' in l:
        w,c=l.split('/'); D[w]=c
    elif l: D[l]=''
MAXP=max(len(x) for s in pre.values() for x in s)
def ok(w):
    if w in D and 'j' not in D[w]: return True
    for i in range(1,min(MAXP,len(w)-1)+1):
        p,r=w[:i],w[i:]
        c=D.get(r)
        if c and any(p in pre[x] for x in c if x!='j'): return True
        if r.startswith('וו'):
            c=D.get(r[1:])
            if c and any(p in pre[x] for x in c if x!='j'): return True
    return False
F=wordfreq.get_frequency_dict('he',wordlist='large')
heb=re.compile(r"^[א-ת]{2,}$")
