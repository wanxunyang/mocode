import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';

export const jevId = ':local-joyfox-jev:';
const python = process.env.MOCODE_JEV_PYTHON || 'D:/miniconda/envs/llm_ft/python.exe';
const home = process.env.MOCODE_JEV_HOME || 'F:/mocode/.mocode';
const weights = path.join(home, 'models/joyfox/Qwen3.5-0.8B-JEV');
const head = process.env.MOCODE_JEV_HEAD || path.join(home, 'jev-train', 'best.safetensors');
const libs = path.join(home, 'jev-train/libs');

// 单句一次前向，编码与训练时的四个读取位置一致。仅使用本机权重。
const worker = String.raw`
import sys, json, torch
from transformers import AutoTokenizer,Qwen3_5TextModel,Qwen3_5TextConfig
from safetensors.torch import load_file
from pathlib import Path
root=Path(sys.argv[1]);torch.set_num_threads(4)
tok=AutoTokenizer.from_pretrained(root/'tokenizer',local_files_only=True)
model=Qwen3_5TextModel(Qwen3_5TextConfig.from_pretrained(root/'backbone',local_files_only=True))
model.load_state_dict(load_file(root/'backbone/model.safetensors'),assign=True)
model.eval().to('cuda',dtype=torch.bfloat16)
w={k:v.float().cuda() for k,v in load_file(sys.argv[2]).items()}
def enc(s): return tok.encode(s,add_special_tokens=False)
def proj(x,k): return x.float()@w[k+'.weight'].T+w[k+'.bias']
suffix=enc('Question (choice):\n判断用户最新话语对助手的实际意图，背景只用于理解指代和省略。\n'); ends=[]
for option in ['execute: 直接委托助手做事、查询、修改要求或回答待答问题','stop: 暂停或取消正在进行的工作','ignore: 闲聊、转述、假设、问方法、否定新操作或没有直接委托']:
 suffix+=enc('Option:\n'+option+'\n');ends.append(len(suffix)-1)
suffix+=enc('Decision:\n')
with torch.inference_mode():
 for line in sys.stdin:
  ids=enc('State:\n'+json.dumps(json.loads(line),ensure_ascii=False,sort_keys=True)+'\n')
  if len(ids)+len(suffix)>1024: print('2',flush=True);continue
  h=model(input_ids=torch.tensor([ids+suffix],device='cuda'),use_cache=False).last_hidden_state[0]
  logits=proj(h[[len(ids)+i for i in ends]],'key')@proj(h[-1],'query')
  if not torch.isfinite(logits).all(): raise ValueError('invalid score')
  print(logits.argmax().item(),flush=True)
`;

export class LocalJev {
  private child?: ChildProcessWithoutNullStreams;
  onFailure?: () => void;
  private pending?: (label?: string) => void;
  available() { return [python,libs,head,path.join(weights,'backbone/model.safetensors'),path.join(weights,'tokenizer/tokenizer.json')].every(f=>path.isAbsolute(f) && existsSync(f)); }
  check() { if (!this.available()) throw new Error('未找到本地 Jev 环境或权重'); }
  release() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.pending?.();
  }
  async classify(input: object, signal: AbortSignal): Promise<0|1|2> {
    this.check();
    if (this.pending || signal.aborted) throw new Error('Jev 请求不可用');
    if (!this.child) {
      const child = this.child = spawn(python,['-s','-u','-c',worker,weights,head],{
        windowsHide:true,cwd:libs,env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,
          PYTHONPATH:libs,PYTHONUTF8:'1',HF_HUB_OFFLINE:'1',TEMP:process.env.TEMP,USERPROFILE:process.env.USERPROFILE}});
      const failed = () => {
        if (child !== this.child) return;
        this.release();
        this.onFailure?.();
      };
      child.stderr.resume();
      child.once('error',failed).once('exit',failed);
      child.stdin.on('error',failed);
      createInterface({input:child.stdout}).on('line',line=>{
        if (child === this.child) this.pending?.(line);
      });
    }
    const child = this.child;
    return new Promise((resolve,reject)=>{
      const abort = () => this.release();
      const timer = setTimeout(abort,60000);
      this.pending = label => {
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        if (label === '0'||label === '1'||label === '2') resolve(Number(label) as 0|1|2);
        else { this.release(); reject(new Error('Jev 推理失败或已取消')); }
      };
      signal.addEventListener('abort',abort,{once:true});
      child.stdin.write(JSON.stringify(input)+'\n');
    });
  }
}
